/**
 * Durable consumers: whoever must hear events at least once (the hook engine, each system that listens, a
 * forwarder) reads the log after its cursor, kept in `eventConsumers` so it survives restarts and moves between hubs.
 *
 * - **One hub at a time** drives a consumer, through a named lease (`events:consumer:<id>`, as scheduled jobs use);
 *   during an update the old hub holds it until it drains, and the new one takes it with the same cursor.
 * - **Woken** by `poke` (the bus's `event`, local or from another hub): only the consumers whose patterns match the
 *   event's name (or family) wake; the rest move their cursors past it on their next poll. Otherwise polling every 2 s
 *   while there is work and every 30 s while idle. A poke that comes while a consumer is stepping is kept (`poked`), so
 *   it steps again at once rather than sleeping past an event committed after its read.
 * - **The loop** reads a page (200) after the cursor without payloads, matches names and families, reads whole only
 *   the events that match, asks the audience judge whether the consumer may see each event now, and hands what is
 *   left to its handler in batches (at most 50 events, 256 KB). The cursor moves only once the handler has durably
 *   taken them: at least once, so handlers are keyed by `event.id`. A step that changed nothing saves nothing.
 * - **Gaps** (Postgres commit order: a seq taken before another commits after it) are seqs below the cursor the
 *   consumer hasn't seen; each poll reads them again for up to 2 minutes, then gives up on them. SQLite finds none.
 * - **Failures** leave the cursor where it was and back off (1 s up to 5 min), one event at a time after the first
 *   failure. After 10 on the same event it is parked as poisoned, the consumer moves on, and admins are told
 *   (`hub/consumer.behind`). A handler that can't take events now (a system that isn't connected) throws
 *   `ConsumerPaused`: no failure, no backoff, it waits for a poke.
 * - **Behind**: past 10,000 events or an hour, the consumer is `behind` and admins (and its owner) are told once. How
 *   far behind it is gets measured at most once a minute (`lagEvery`), and on every step while it is `behind`.
 *   Events retention removes before a consumer read them are counted for it by the retention job, which tells it; the
 *   cursor needs no move, since it reads on from the oldest kept.
 */
import type { Logger } from '@ayepi/log';
import {
  EVENT_BATCH_MAX, EVENT_BEHIND_AGE, EVENT_BEHIND_EVENTS, EVENT_DELIVERY_BYTES_MAX, EVENT_GAP_GIVE_UP, EVENT_PAGE, EVENT_POISON_AFTER, eventView, matchesEventPattern,
  type ActorId, type QualifiedName, type EventConsumerKind, type EventConsumerRecord, type EventGap, type EventRecord, type EventView,
} from '@fnloom/core';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import type { HeldLease, NamedLeases } from '../updates/ownership.ts';
import { AudienceJudge, type EventVisibility } from './audience.ts';

/** Thrown by a handler that can't take events now (not a failure): the consumer pauses until it is poked. */
export class ConsumerPaused extends Error {
  override readonly name = 'ConsumerPaused';
}

/** A durable consumer. */
export interface ConsumerSpec {
  /** `<kind>:<name>` (`system:tasks`), or a module's own (`hooks`). */
  readonly id: string;
  readonly kind: EventConsumerKind;
  /** The patterns it hears (`tasks/task.done`, `*\/mail.received`, `tasks/*`). */
  readonly filter: readonly string[];
  /** Whether (and for whom) it may see an event now; default every event. */
  readonly visible?: (event: EventRecord, judge: AudienceJudge) => Promise<EventVisibility>;
  /** Whether it hears test events. */
  readonly tests?: boolean;
  /** The person told when it falls behind (a hook's owner), besides admins. */
  readonly owner?: ActorId;
  /** Take a batch; resolve once it is durably taken. Throw `ConsumerPaused` when it can't take any now. */
  handle(events: readonly EventView[]): Promise<void>;
  /**
   * An event type it hears was turned off by an admin (it hears nothing of it until it is on again), or on again:
   * told once per switch, so the hook engine can pause its hooks and tell their owners once.
   */
  switched?(name: QualifiedName, enabled: boolean): void | Promise<void>;
}

/** The event a poke is for: only consumers whose patterns match it wake (`EventConsumers.poke`). */
export interface PokedEvent {
  readonly name: QualifiedName;
  readonly family?: string | undefined;
  readonly test?: boolean | undefined;
}

/** Whether a consumer hears an event: one of its patterns matches its name or family, and a test event only if it hears tests. */
export function hears(spec: Pick<ConsumerSpec, 'filter' | 'tests'>, event: PokedEvent): boolean {
  if (event.test === true && spec.tests !== true) return false;
  return spec.filter.some((pattern) => matchesEventPattern(pattern, event.name, event.family));
}

/**
 * The event a bus `event` pokes for: its name, family and test mark, or `undefined` (every consumer wakes) when it came
 * from a hub that doesn't send its family yet.
 */
export function pokedEvent(event: { readonly name: QualifiedName; readonly family?: string | null | undefined; readonly test?: true | undefined }): PokedEvent | undefined {
  if (event.family === undefined) return undefined;
  return { name: event.name, ...(event.family === null ? {} : { family: event.family }), ...(event.test === true ? { test: true } : {}) };
}

/** A registered consumer. */
export interface ConsumerHandle {
  /** Wake it now. */
  poke(): void;
  /** Stop driving it (its cursor stays). */
  stop(): Promise<void>;
  /** Drive it once now, as the loop would (tests, and the first step after registering). */
  step(): Promise<StepResult>;
}

/** What one step did. */
export type StepResult = 'more' | 'idle' | 'gaps' | 'paused' | 'failed' | 'not-held';

/** What the consumers read and do. */
export interface EventConsumersDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Pick<Logger, 'info' | 'warn'>;
  /** Named leases shared by the hubs on the data; absent: this hub drives every consumer. */
  readonly leases?: Pick<NamedLeases, 'keep'>;
  /** Tell admins (and an owner) a consumer is behind, lost events or parked one (`hub/consumer.behind`). */
  readonly behind: (report: { consumer: string; kind: string; lag: number; age: number; lost?: number; why?: string; owner?: ActorId }) => Promise<void>;
  /** Poll intervals (ms): while there is work, and idle. */
  readonly pollActive?: number;
  readonly pollIdle?: number;
  /** The most failures backoff waits after (ms, default 5 min). */
  readonly backoffMax?: number;
  /** How often how far behind a consumer is gets measured (ms, default 1 minute); every step while it is `behind`. */
  readonly lagEvery?: number;
}

/** The most gaps a consumer keeps. */
const MAX_GAPS = 1_000;

/** What a page is read without: the payloads, read whole only for the events the consumer hears. */
const PAGE_UNREAD = { payload: undefined };

/** Whether two gap lists are the same. */
function sameGaps(a: readonly EventGap[], b: readonly EventGap[]): boolean {
  return a.length === b.length && a.every((gap, index) => {
    const other = b[index];
    return other !== undefined && gap.seq === other.seq && gap.seen === other.seen;
  });
}

/** One running consumer. */
class Consumer implements ConsumerHandle {
  readonly #spec: ConsumerSpec;
  get spec(): ConsumerSpec { return this.#spec; }
  readonly #deps: EventConsumersDeps;
  #stopped = false;
  #wake: (() => void) | undefined;
  /** A poke came while no sleep was waiting (it was stepping): step again before sleeping. */
  #poked = false;
  /** When how far behind it is was last measured (`#lag`). */
  #lagAt = Number.NEGATIVE_INFINITY;
  #loop: Promise<void> | undefined;
  #lease: HeldLease | undefined;
  #stepping: Promise<StepResult> | undefined;

  constructor(spec: ConsumerSpec, deps: EventConsumersDeps) {
    this.#spec = spec;
    this.#deps = deps;
  }

  run(): void {
    this.#loop ??= this.#drive();
  }

  poke(): void {
    if (this.#wake === undefined) this.#poked = true;
    else this.#wake();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#wake?.();
    await this.#loop;
    await this.#lease?.release();
  }

  async #drive(): Promise<void> {
    const active = this.#deps.pollActive ?? 2_000;
    const idle = this.#deps.pollIdle ?? 30_000;
    let failures = 0;
    while (!this.#stopped) {
      let result: StepResult;
      // a poke from here on, while it steps, is kept for after the step
      this.#poked = false;
      try {
        result = await this.step();
      } catch (error) {
        this.#deps.log.warn('events.consumer.step-failed', { consumer: this.#spec.id, error: error instanceof Error ? error.message : String(error) });
        result = 'failed';
      }
      failures = result === 'failed' ? failures + 1 : 0;
      // pokes wake it for new events; gaps are read again while they may still fill
      const wait = result === 'more' ? 0
        : result === 'failed' ? Math.min(1_000 * 2 ** (failures - 1), this.#deps.backoffMax ?? 300_000)
          : result === 'gaps' ? active
            : idle;
      // poked while it stepped: an event may have been committed after its read, so it steps again at once (a failing
      // handler still backs off)
      if (result !== 'failed' && this.#takePoke()) continue;
      if (wait > 0) await this.#sleep(wait);
    }
  }

  /** Whether a poke came while it stepped (and forget it). */
  #takePoke(): boolean {
    const poked = this.#poked;
    this.#poked = false;
    return poked;
  }

  /** Sleep until `ms` pass or a poke. */
  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.#wake = undefined; resolve(); }, ms);
      timer.unref();
      this.#wake = () => { clearTimeout(timer); this.#wake = undefined; resolve(); };
    });
  }

  /** One step, never two at once. */
  step(): Promise<StepResult> {
    this.#stepping ??= this.#step().finally(() => { this.#stepping = undefined; });
    return this.#stepping;
  }

  async #held(): Promise<boolean> {
    const leases = this.#deps.leases;
    if (leases === undefined) return true;
    if (this.#lease?.held() === true) return true;
    this.#lease = await leases.keep(`events:consumer:${this.#spec.id}`);
    return this.#lease !== undefined;
  }

  async #row(): Promise<EventConsumerRecord> {
    const table = this.#deps.store.table('eventConsumers');
    const had = await table.get(this.#spec.id);
    const filter = [...this.#spec.filter];
    if (had !== undefined) {
      if (JSON.stringify(had.filter) === JSON.stringify(filter) && had.tests === this.#spec.tests) return had;
      const changed = { ...had, filter, ...(this.#spec.tests === undefined ? {} : { tests: this.#spec.tests }), updatedAt: this.#deps.clock() };
      await table.put(changed);
      return changed;
    }
    // a new consumer hears what happens from now on
    const head = (await this.#deps.store.table('events').find({ order: [['seq', 'desc']], limit: 1 })).items[0]?.seq ?? 0;
    const made: EventConsumerRecord = {
      id: this.#spec.id, kind: this.#spec.kind, filter, cursor: head, gaps: [], poisoned: [], failures: 0, status: 'running', updatedAt: this.#deps.clock(),
      ...(this.#spec.tests === undefined ? {} : { tests: this.#spec.tests }),
    };
    await table.put(made);
    return made;
  }

  async #step(): Promise<StepResult> {
    if (this.#stopped) return 'idle';
    if (!await this.#held()) return 'not-held';
    const { store, clock } = this.#deps;
    const table = store.table('eventConsumers');
    let row = await this.#row();
    const now = clock();
    const save = async (patch: Partial<EventConsumerRecord>): Promise<void> => { row = { ...row, ...patch, updatedAt: clock() }; await table.put(row); };

    // gaps: read again until found or given up on
    const gaps = row.gaps.filter((gap) => gap.seen > now - EVENT_GAP_GIVE_UP);
    const filled = gaps.length === 0 ? [] : (await store.table('events').find({ where: { seq: { in: gaps.map((gap) => gap.seq) } }, order: [['seq', 'asc']], limit: gaps.length })).items;
    // the page without payloads (up to 64 KB each); the events this consumer hears are read whole
    const light = (await store.table('events').find({ where: { seq: { gt: row.cursor } }, order: [['seq', 'asc']], limit: EVENT_PAGE, unread: PAGE_UNREAD })).items;
    const heard = light.filter((event) => hears(this.#spec, event)).map((event) => event.seq);
    const whole = heard.length === 0 ? new Map<number, EventRecord>()
      : new Map((await store.table('events').find({ where: { seq: { in: heard } }, order: [['seq', 'asc']], limit: heard.length })).items.map((event) => [event.seq, event]));
    const page = light.map((event) => whole.get(event.seq) ?? event);
    // heard, but gone before it was read whole (retention): passed over, as if it had been removed first
    const gone = new Set(heard.filter((seq) => !whole.has(seq)));
    const newGaps: EventGap[] = [];
    let expected = row.cursor + 1;
    for (const event of page) {
      for (let seq = expected; seq < event.seq && newGaps.length + gaps.length < MAX_GAPS; seq += 1) newGaps.push({ seq, seen: now });
      expected = event.seq + 1;
    }
    const filledSeqs = new Set(filled.map((event) => event.seq));
    let keptGaps = gaps.filter((gap) => !filledSeqs.has(gap.seq));

    // what the gaps brought, then the page, each in seq order
    const judge = new AudienceJudge(store);
    const wanted = async (event: EventRecord): Promise<EventView | undefined> => {
      if (gone.has(event.seq) || !hears(this.#spec, event)) return undefined;
      const visibility = this.#spec.visible === undefined ? { visible: true as const } : await this.#spec.visible(event, judge);
      return visibility.visible ? eventView(event, { for: visibility.for }) : undefined;
    };
    const single = row.failures > 0;
    const run = async (events: readonly EventRecord[]): Promise<{ done: number; failed?: { event: EventRecord; error: unknown } }> => {
      let batch: Array<{ record: EventRecord; view: EventView }> = [];
      let bytes = 0;
      let done = 0;
      const send = async (): Promise<{ event: EventRecord; error: unknown } | undefined> => {
        if (batch.length === 0) return undefined;
        try {
          await this.#spec.handle(batch.map((one) => one.view));
        } catch (error) {
          return { event: batch[0]?.record ?? events[0] as EventRecord, error }; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a failed batch has at least one event
        }
        done = events.indexOf(batch.at(-1)?.record as EventRecord) + 1; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the batch's last, sent just now
        batch = [];
        bytes = 0;
        return undefined;
      };
      for (const [index, record] of events.entries()) {
        const view = await wanted(record);
        if (view === undefined) { if (batch.length === 0) done = index + 1; continue; }
        const size = JSON.stringify(view).length;
        if (batch.length > 0 && (batch.length >= (single ? 1 : EVENT_BATCH_MAX) || bytes + size > EVENT_DELIVERY_BYTES_MAX)) {
          const failed = await send();
          if (failed !== undefined) return { done, failed };
        }
        batch.push({ record, view });
        bytes += size;
      }
      const failed = await send();
      if (failed !== undefined) return { done, failed };
      return { done: events.length };
    };

    const fromGaps = await run(filled);
    const failure = fromGaps.failed ?? undefined;
    if (failure === undefined) {
      const fromPage = await run(page);
      const reached = fromPage.done === 0 ? row.cursor : (page[fromPage.done - 1]?.seq ?? row.cursor);
      keptGaps = [...keptGaps, ...newGaps.filter((gap) => gap.seq < reached)];
      if (fromPage.failed === undefined) {
        const status = row.status === 'paused' ? 'running' : row.status;
        // nothing moved: nothing to save
        if (reached !== row.cursor || row.failures !== 0 || status !== row.status || !sameGaps(keptGaps, row.gaps)) {
          await save({ cursor: reached, gaps: keptGaps, failures: 0, status });
        }
        if (row.status === 'behind' || now - this.#lagAt >= (this.#deps.lagEvery ?? 60_000)) {
          this.#lagAt = now;
          await this.#lag(row);
        }
        return page.length >= EVENT_PAGE ? 'more' : keptGaps.length > 0 ? 'gaps' : 'idle';
      }
      await save({ cursor: reached, gaps: keptGaps });
      return this.#failed(fromPage.failed, save, row);
    }
    // a gap event failed: the found ones before it are out of the gaps, it stays in them
    const handled = new Set(filled.slice(0, fromGaps.done).map((event) => event.seq));
    await save({ gaps: keptGaps.concat(gaps.filter((gap) => filledSeqs.has(gap.seq) && !handled.has(gap.seq))) });
    return this.#failed(failure, save, row);
  }

  #owner(): { owner?: ActorId } {
    return this.#spec.owner === undefined ? {} : { owner: this.#spec.owner };
  }

  /** A handler failure: count it, back off, and after `EVENT_POISON_AFTER` park the event and move past it. */
  async #failed(failed: { event: EventRecord; error: unknown }, save: (patch: Partial<EventConsumerRecord>) => Promise<void>, row: EventConsumerRecord): Promise<StepResult> {
    if (failed.error instanceof ConsumerPaused) {
      if (row.status !== 'paused') await save({ status: 'paused' });
      return 'paused';
    }
    const message = failed.error instanceof Error ? failed.error.message : String(failed.error);
    const failures = row.failures + 1;
    if (failures < EVENT_POISON_AFTER) {
      await save({ failures, lastError: message.slice(0, 500) });
      return 'failed';
    }
    const { event } = failed;
    await save({
      failures: 0, lastError: message.slice(0, 500),
      poisoned: [...row.poisoned, { seq: event.seq, id: event.id, error: message.slice(0, 500), at: this.#deps.clock() }].slice(-100),
      // a poisoned page event moves the cursor past it; a poisoned gap event leaves the gaps
      ...(event.seq > row.cursor ? { cursor: event.seq } : { gaps: row.gaps.filter((gap) => gap.seq !== event.seq) }),
    });
    this.#deps.log.warn('events.consumer.poisoned', { consumer: row.id, event: event.id, error: message });
    await this.#deps.behind({ consumer: row.id, kind: row.kind, lag: 0, age: 0, why: `gave up on ${event.name} (${event.id}) after ${String(EVENT_POISON_AFTER)} failures: ${message.slice(0, 200)}`, ...this.#owner() });
    return 'more';
  }

  /** How far behind it is (its row as the step left it); past the limits it is `behind` and admins are told once. */
  async #lag(row: EventConsumerRecord): Promise<void> {
    const { store, clock } = this.#deps;
    const next = (await store.table('events').find({ where: { seq: { gt: row.cursor } }, order: [['seq', 'asc']], limit: 1 })).items[0];
    const head = next === undefined ? row.cursor : (await store.table('events').find({ order: [['seq', 'desc']], limit: 1 })).items[0]?.seq ?? row.cursor;
    const lag = Math.max(0, head - row.cursor);
    const age = next === undefined ? 0 : Math.max(0, clock() - next.at);
    const behind = lag > EVENT_BEHIND_EVENTS || age > EVENT_BEHIND_AGE;
    const status = behind ? 'behind' : 'running';
    if (row.status !== status || row.lag !== lag) await store.table('eventConsumers').put({ ...row, status, lag, age, updatedAt: clock() });
    if (behind && row.status !== 'behind') await this.#deps.behind({ consumer: row.id, kind: row.kind, lag, age, ...this.#owner() });
  }
}

/** Every durable consumer this hub drives. */
export class EventConsumers {
  readonly #deps: EventConsumersDeps;
  readonly #consumers = new Map<string, Consumer>();
  #running = false;

  constructor(deps: EventConsumersDeps) {
    this.#deps = deps;
  }

  /** Register a consumer (replacing one of the same id) and drive it while the consumers run. */
  register(spec: ConsumerSpec): ConsumerHandle {
    const had = this.#consumers.get(spec.id);
    if (had !== undefined) void had.stop();
    const consumer = new Consumer(spec, this.#deps);
    this.#consumers.set(spec.id, consumer);
    if (this.#running) consumer.run();
    return {
      poke: () => { consumer.poke(); },
      step: () => consumer.step(),
      stop: async () => { if (this.#consumers.get(spec.id) === consumer) this.#consumers.delete(spec.id); await consumer.stop(); },
    };
  }

  /** The consumer of an id, while registered. */
  get(id: string): ConsumerHandle | undefined {
    const consumer = this.#consumers.get(id);
    return consumer === undefined ? undefined : { poke: () => { consumer.poke(); }, step: () => consumer.step(), stop: () => consumer.stop() };
  }

  /**
   * An admin turned an event type off or on: every stored consumer whose patterns match it notes it (`off`), and each
   * one this hub drives that has a `switched` hook hears it once. Answers the ids of the consumers that hear it.
   */
  async switched(name: QualifiedName, family: string | undefined, enabled: boolean): Promise<string[]> {
    const table = this.#deps.store.table('eventConsumers');
    const heard: string[] = [];
    for (const row of await allRows(table)) {
      if (!row.filter.some((pattern) => matchesEventPattern(pattern, name, family))) continue;
      heard.push(row.id);
      const off = new Set(row.off ?? []);
      if (enabled) off.delete(name); else off.add(name);
      const { off: _off, ...rest } = row;
      await table.put({ ...rest, ...(off.size === 0 ? {} : { off: [...off].sort() }), updatedAt: this.#deps.clock() });
      const spec = this.#consumers.get(row.id)?.spec;
      try {
        await spec?.switched?.(name, enabled);
      } catch (error) {
        this.#deps.log.warn('events.consumer.switched-failed', { consumer: row.id, event: name, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return heard;
  }

  /**
   * An event was stored here or on another hub: wake the consumers that hear it (its name or family matches one of
   * their patterns), or every consumer when no event is named. The others read past it on their next poll.
   */
  poke(event?: PokedEvent): void {
    for (const consumer of this.#consumers.values()) {
      if (event === undefined || hears(consumer.spec, event)) consumer.poke();
    }
  }

  start(): void {
    this.#running = true;
    for (const consumer of this.#consumers.values()) consumer.run();
  }

  async stop(): Promise<void> {
    this.#running = false;
    await Promise.all([...this.#consumers.values()].map((consumer) => consumer.stop()));
    this.#consumers.clear();
  }
}
