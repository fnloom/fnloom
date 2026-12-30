/**
 * The hub's event log (`events`): every emit, a system's or the hub's own, goes through `EventService.emit`.
 *
 * 1. **Look up** the declaration in the catalog. Undeclared: dropped (`undeclared`). Off: dropped and counted only
 *    (`off`), so an admin sees "would have fired 12 times today".
 * 2. **Check** the payload with its declared gin type, unknown keys refused (`invalid`), at most 64 KB encoded (`size`).
 *    Untrusted fields are stored as they are and fenced wherever a model reads them.
 * 3. **Stamp** the id, the time and the source: system and instance from the link, the run's person and chat from the
 *    run (never the caller's word), the cause and its depth, the audience read from the payload (`stampAudience`, with
 *    a record's owner looked up now), the subject and its key, and the rendered title.
 * 4. **Rate**: over its cap, dropped (`rate`). **Dedupe**: an emitter's key seen within a day, dropped (`duplicate`).
 * 5. **Insert**, with the next hub-wide seq (one counter all hubs on the data share). `emit(…, { store: tx })` writes
 *    inside a caller's transaction, so a record event is in the log exactly when the record's change committed.
 * 6. **After the commit**: `event` on the bus (seq and name, never the payload) nudges the consumers here and, across
 *    hubs, there; `onStored` listeners hear it (the indexer is the seam for search and embedding).
 *
 * Counts per event and hour (stored and dropped, by reason) are gathered in memory and written every few seconds to
 * this hub's own row (`eventCounts`), kept 400 days. Drops are summed once a minute per system and event as
 * `hub/events.dropped`, and a system that drops more than 10,000 in 10 minutes earns its admins a notice.
 */
import { Buffer } from 'node:buffer';
import type { Logger } from '@ayepi/log';
import {
  checkGinValue, EVENT_PAYLOAD_MAX, IDS, QualifiedName, eventHour, mintId, qualify, renderEventTitle, splitName, stampAudience,
  type ActorId, type EventDropReason, type EventId, type EventRecord, type GinTypeDef, type InstanceName, type JsonObject, type RunId, type SessionId, type StampedAudience, type SystemName,
} from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import type { HubStore } from '../store/index.ts';
import { AudienceJudge, type EventViewer, type EventVisibility } from './audience.ts';
import { HUB_EVENTS_SYSTEM, type EventCatalog } from './catalog.ts';
import { EventRateGate } from './rate.ts';

/** Where an emit comes from. A system's emits carry its link's system and instance; the hub's own, `hub`. */
export interface EmitSource {
  readonly system: SystemName;
  readonly instance?: InstanceName | undefined;
  /** The run it happens in (checked to be the emitter's by the caller): its person and chat are stamped from it. */
  readonly run?: RunId | undefined;
  /** Who caused it, when there is no run (a hub event: the person who acted). */
  readonly actor?: ActorId | undefined;
  readonly chat?: SessionId | undefined;
  /** A test event (`hub/event_emit_test`): only listeners that ask for test events hear it. */
  readonly test?: boolean | undefined;
}

/** One emit. */
export interface HubEmit {
  /** The local name (`task.state_changed`), or the full one. */
  readonly name: string;
  readonly payload: JsonObject;
  readonly cause?: EventId | undefined;
  readonly subjectKey?: string | undefined;
  readonly dedupe?: string | undefined;
  /**
   * The hub's own emitters only (never a system's word): the audience stamped as given, where the declaration's rule
   * can't say it (a removed record's last owner, a bulk change of one type: whoever sees that type).
   */
  readonly audience?: readonly StampedAudience[] | undefined;
}

/** What became of an emit. */
export interface EmitDone {
  readonly stored: boolean;
  readonly id?: EventId | undefined;
  readonly seq?: number | undefined;
  readonly why?: EventDropReason | undefined;
  readonly problem?: string | undefined;
}

/** The cause a run carries (the hook engine stamps its runs with the event they react to); the seam it fills. */
export interface RunCause {
  readonly event: EventId;
  readonly depth: number;
  /** The hook whose run it is (or a run below it): events it causes are stamped with it. */
  readonly hook?: QualifiedName | undefined;
}

/** What the service reads and does. */
export interface EventServiceDeps {
  readonly store: HubStore;
  readonly bus: Pick<EventBus, 'publish'>;
  readonly clock: () => number;
  readonly log: Pick<Logger, 'info' | 'warn' | 'error'>;
  readonly catalog: EventCatalog;
  /** This hub process (its counts row). */
  readonly boot: string;
  /** Whether the hub keeps systems' audit entries (`audit.systems`): an event declared `audit: true` writes one. */
  readonly keepsAudit?: () => boolean;
  /** Check a payload against a type the plain registry can't parse (it names stored types): the hub catalog's check. */
  readonly check?: (system: SystemName, type: GinTypeDef, value: unknown) => Promise<string[]>;
  /**
   * The cause a run carries, when it has one (the hook engine's runs). `store` is the one to read with: inside a
   * record save's transaction it is the transaction's, and nothing else may be read then.
   */
  readonly runCause?: (run: RunId, store: HubStore) => Promise<RunCause | undefined>;
  /** Hears each event published, stored (`dropped` undefined) or dropped and why: the hub's metrics (`observeEvent`). */
  readonly counted?: (name: string, dropped: EventDropReason | undefined) => void;
  /** The hub-wide emits per minute (default `EVENT_HUB_RATE`). */
  readonly hubRate?: number;
}

/** Counts gathered in memory until the next flush. */
interface Tally {
  count: number;
  dropped: number;
  droppedBy: Partial<Record<EventDropReason, number>>;
}

/** The seq counter every hub on the data shares (the store's work key/value store, in the store's transactions). */
export const SEQ_KEY = 'events:seq';
/** How often counts are written (ms). */
const FLUSH_EVERY = 5_000;
/** Drops a system may make in `NOISY_WINDOW` before its admins are told. */
const NOISY_DROPS = 10_000;
const NOISY_WINDOW = 600_000;

/**
 * The data step `events.seq-floor`: raise the shared seq counter to the newest stored event's, so a store restored or
 * moved without its work counters never hands out a seq the log already has. Returns how far it moved it.
 */
export async function raiseSeqFloor(store: HubStore): Promise<number> {
  const newest = (await store.table('events').find({ order: [['seq', 'desc']], limit: 1 })).items[0]?.seq ?? 0;
  const kv = store.ports.work.store;
  const now = Number(await kv.get(SEQ_KEY) ?? '0');
  if (now >= newest) return 0;
  await kv.increment(SEQ_KEY, newest - now);
  return newest - now;
}

/** The hub's event log and its emit path. */
export class EventService {
  readonly #deps: EventServiceDeps;
  readonly #rate: EventRateGate;
  readonly #tallies = new Map<string, Tally>();
  /** Drops by `system|event|why` since the last summary. */
  readonly #drops = new Map<string, number>();
  /** Drops per system in the noisy window, and when it was last told. */
  readonly #noisy = new Map<string, { start: number; count: number; told: boolean }>();
  readonly #stored = new Set<(record: EventRecord) => void>();
  #flushTimer: NodeJS.Timeout | undefined;
  #summaryTimer: NodeJS.Timeout | undefined;

  constructor(deps: EventServiceDeps) {
    this.#deps = deps;
    this.#rate = new EventRateGate(deps.clock, deps.hubRate);
  }

  /** Start writing counts and summing drops on timers. */
  start(): void {
    this.#flushTimer ??= setInterval(() => { void this.flush(); }, FLUSH_EVERY);
    this.#flushTimer.unref();
    this.#summaryTimer ??= setInterval(() => { void this.summarizeDrops(); }, 60_000);
    this.#summaryTimer.unref();
  }

  /** Stop the timers and write what is gathered. */
  async stop(): Promise<void> {
    if (this.#flushTimer !== undefined) clearInterval(this.#flushTimer);
    if (this.#summaryTimer !== undefined) clearInterval(this.#summaryTimer);
    this.#flushTimer = undefined;
    this.#summaryTimer = undefined;
    await this.flush();
  }

  /** Hear every stored event after its commit (the indexer's seam). */
  onStored(listener: (record: EventRecord) => void): () => void {
    this.#stored.add(listener);
    return () => { this.#stored.delete(listener); };
  }

  /**
   * Emit one event. `store` is a transaction's store to write inside it (record events); the bus is told after the
   * commit only when the caller passes `afterCommit` (and calls it), else at once.
   */
  async emit(source: EmitSource, input: HubEmit, options: { readonly store?: HubStore; readonly afterCommit?: (publish: () => void) => void } = {}): Promise<EmitDone> {
    const full = QualifiedName.safeParse(input.name);
    const name = full.success ? full.data : qualify(source.system, input.name);
    if (splitName(name).system !== source.system) return this.#drop(name, source.system, 'undeclared', `${source.system} can't emit ${name}`);
    const store = options.store ?? this.#deps.store;
    // inside a transaction only its store may be read: the catalog reads through it, and never syncs a contract there
    let entry = await this.#deps.catalog.get(name, options.store);
    if (entry === undefined && source.system !== HUB_EVENTS_SYSTEM && options.store === undefined) {
      // its contract may have changed since the catalog last synced it
      await this.#deps.catalog.syncSystem(source.system);
      entry = await this.#deps.catalog.get(name);
    }
    if (entry === undefined || entry.record.status === 'gone') return this.#drop(name, source.system, 'undeclared', `${name} is not a declared event`);
    const { record: type } = entry;
    if (!type.enabled) return this.#drop(name, source.system, 'off');
    const problems = await this.#check(source.system, entry, input.payload);
    if (problems.length > 0) return this.#drop(name, source.system, 'invalid', problems.join('; '));
    const size = Buffer.byteLength(JSON.stringify(input.payload));
    if (size > EVENT_PAYLOAD_MAX) return this.#drop(name, source.system, 'size', `the payload is ${String(size)} bytes; at most ${String(EVENT_PAYLOAD_MAX)}`);
    if (!this.#rate.take(name, EventRateGate.capOf(type.decl.rate?.perMinute, type.rateCap))) return this.#drop(name, source.system, 'rate');

    const now = this.#deps.clock();
    const { actor, chat, cause, depth, causeHook } = await this.#context(source, input, store);
    // an audience given is the hub's own word (the link's emits never carry one)
    const aud = await this.#owners(input.audience === undefined ? stampAudience(type.decl.audience, input.payload) : [...input.audience], store);
    const subject = type.decl.subject;
    const subjectId = subject === undefined ? undefined : input.payload[subject.field];
    const subjectKind = subject === undefined ? undefined : 'record' in subject ? subject.record : subject.kind;
    const subjectKey = input.subjectKey ?? (typeof subjectId === 'string' && subjectKind !== undefined ? `${subjectKind}:${subjectId}` : undefined);
    const id = mintId('event');
    if (input.dedupe !== undefined) {
      const seen = await store.table('eventDedupes').get({ name, dedupe: input.dedupe });
      if (seen !== undefined && seen.at > now - 86_400_000) return this.#drop(name, source.system, 'duplicate');
      await store.table('eventDedupes').put({ name, dedupe: input.dedupe, event: id, at: now });
    }
    const seq = await store.ports.work.store.increment(SEQ_KEY, 1);
    const record: EventRecord = {
      id, seq, name, system: source.system, at: now, aud, typeHash: type.typeHash, title: renderEventTitle(type.decl.title, input.payload), depth,
      sensitivity: type.decl.sensitivity ?? 'normal', size,
      ...(source.instance === undefined ? {} : { instance: source.instance }),
      ...(actor === undefined ? {} : { actor }),
      ...(source.run === undefined ? {} : { run: source.run }),
      ...(chat === undefined ? {} : { chat }),
      ...(typeof subjectId === 'string' && subjectKind !== undefined ? { subjectKind, subjectId } : {}),
      ...(subjectKey === undefined ? {} : { subjectKey }),
      ...(ownerOf(aud) === undefined ? {} : { audOwner: ownerOf(aud) }),
      ...(type.keep === 'summary' ? {} : { payload: input.payload }),
      ...(cause === undefined ? {} : { cause }),
      ...(causeHook === undefined ? {} : { causeHook }),
      ...(input.dedupe === undefined ? {} : { dedupe: input.dedupe }),
      ...(source.test === true ? { test: true as const } : {}),
      ...(type.decl.family === undefined ? {} : { family: type.decl.family }),
    };
    await store.table('events').insert(record);
    const publish = (): void => {
      // counted once it is in the log: a transaction that rolls back never calls this
      this.#tally(name, now, undefined);
      this.#deps.bus.publish('event', {
        seq, id, name, system: source.system,
        family: record.family ?? null, ...(record.test === true ? { test: true as const } : {}),
      });
      if (type.decl.audit === true && actor !== undefined) this.#audit(record, actor);
      for (const listener of this.#stored) {
        try { listener(record); } catch (error) { this.#deps.log.warn('events.stored.listener-failed', { error: error instanceof Error ? error.message : String(error) }); }
      }
    };
    if (options.afterCommit === undefined) publish(); else options.afterCommit(publish);
    return { stored: true, id, seq };
  }

  /** The payload's problems against its declared type, unknown keys refused; none when it fits. */
  async #check(system: SystemName, entry: NonNullable<Awaited<ReturnType<EventCatalog['get']>>>, payload: JsonObject): Promise<string[]> {
    if (entry.type !== undefined) {
      const checked = checkGinValue(entry.type, payload, { unknownKeys: 'refuse', repair: false, label: `the payload of ${entry.record.name}` });
      return checked.ok ? [] : [checked.message];
    }
    // a payload naming stored types: checked in the system's scope by the hub catalog, when it is wired
    return this.#deps.check === undefined ? [] : this.#deps.check(system, entry.record.decl.payload, payload);
  }

  /** Who caused it and where: the run's person and chat when it has a run, the cause and how deep its chain is. */
  async #context(source: EmitSource, input: HubEmit, store: HubStore): Promise<{ actor?: ActorId | undefined; chat?: SessionId | undefined; cause?: EventId | undefined; depth: number; causeHook?: QualifiedName | undefined }> {
    let actor = source.actor;
    let chat = source.chat;
    let cause = input.cause;
    let depth = 0;
    let causeHook: QualifiedName | undefined;
    if (source.run !== undefined) {
      const run = await store.table('runs').get(source.run);
      if (run !== undefined) {
        actor = (await store.table('turns').get(run.turn))?.user.id ?? run.actor;
        chat ??= run.session;
      }
      const carried = await this.#deps.runCause?.(source.run, store);
      if (carried !== undefined && cause === undefined) { cause = carried.event; depth = carried.depth + 1; causeHook = carried.hook; }
    }
    if (cause !== undefined && depth === 0) {
      const before = await store.table('events').get(cause);
      depth = (before?.depth ?? 0) + 1;
    }
    return { actor, chat, cause, depth, causeHook };
  }

  /** Each record rule with its record's owner now, so a removed record's last owner still applies. */
  async #owners(aud: StampedAudience[], store: HubStore): Promise<StampedAudience[]> {
    return Promise.all(aud.map(async (rule) => {
      if (rule.kind !== 'record') return rule;
      const id = IDS.record.safeParse(rule.id);
      const record = id.success ? await store.table('records').get(id.data) : undefined;
      return record?.owner === undefined ? rule : { ...rule, owner: record.owner };
    }));
  }

  #audit(record: EventRecord, caller: ActorId): void {
    if (this.#deps.keepsAudit?.() !== true) return;
    const detail = record.payload !== undefined && JSON.stringify(record.payload).length <= 4_000 ? record.payload : undefined;
    this.#deps.bus.publish('system.audit', {
      system: record.system, instance: record.instance ?? ('main' as InstanceName), caller, action: splitName(record.name).local, // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the default instance
      target: { type: record.subjectKind ?? 'event', id: record.subjectId ?? record.id }, at: record.at,
      ...(record.run === undefined ? {} : { run: record.run }),
      ...(detail === undefined ? {} : { detail }),
    });
  }

  #drop(name: QualifiedName, system: SystemName, why: EventDropReason, problem?: string): EmitDone {
    this.#tally(name, this.#deps.clock(), why);
    if (why !== 'off' && name !== 'hub/events.dropped') {
      const key = `${system}|${name}|${why}`;
      this.#drops.set(key, (this.#drops.get(key) ?? 0) + 1);
      this.#noted(system);
    }
    return { stored: false, why, ...(problem === undefined ? {} : { problem }) };
  }

  /** A system's drops in the noisy window; past 10,000 its admins hear it once per window. */
  #noted(system: SystemName): void {
    const now = this.#deps.clock();
    let noisy = this.#noisy.get(system);
    if (noisy === undefined || noisy.start < now - NOISY_WINDOW) { noisy = { start: now, count: 0, told: false }; this.#noisy.set(system, noisy); }
    noisy.count += 1;
    if (noisy.count > NOISY_DROPS && !noisy.told) {
      noisy.told = true;
      this.#deps.bus.publish('system.notice', {
        system, title: 'Too many events dropped',
        body: `${system} had more than ${String(NOISY_DROPS)} events dropped in 10 minutes (over their rate, too big or invalid). Admin › Events shows which.`,
      });
    }
  }

  #tally(name: string, at: number, dropped: EventDropReason | undefined): void {
    this.#deps.counted?.(name, dropped);
    const key = `${name}\u0000${eventHour(at)}`;
    const tally = this.#tallies.get(key) ?? { count: 0, dropped: 0, droppedBy: {} };
    if (dropped === undefined) tally.count += 1;
    else { tally.dropped += 1; tally.droppedBy[dropped] = (tally.droppedBy[dropped] ?? 0) + 1; }
    this.#tallies.set(key, tally);
  }

  /** Write the gathered counts to this hub's rows. */
  async flush(): Promise<void> {
    const tallies = [...this.#tallies];
    this.#tallies.clear();
    for (const [key, tally] of tallies) {
      const [named = '', hour = ''] = key.split('\u0000');
      const parsed = QualifiedName.safeParse(named);
      if (!parsed.success) continue;
      const name = parsed.data;
      try {
        const table = this.#deps.store.table('eventCounts');
        const row = { name, hour, boot: this.#deps.boot };
        const had = await table.get(row);
        const droppedBy = { ...had?.droppedBy };
        for (const [why, n] of Object.entries(tally.droppedBy) as Array<[EventDropReason, number]>) droppedBy[why] = (droppedBy[why] ?? 0) + n; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the tally's own keys
        await table.put({ ...row, at: Date.parse(`${hour}:00:00Z`), count: (had?.count ?? 0) + tally.count, dropped: (had?.dropped ?? 0) + tally.dropped, droppedBy });
      } catch (error) {
        this.#deps.log.warn('events.counts.flush-failed', { name, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /** Sum the minute's drops as `hub/events.dropped`, one per system, event and reason. */
  async summarizeDrops(): Promise<void> {
    const drops = [...this.#drops];
    this.#drops.clear();
    for (const [key, count] of drops) {
      const [system = '', event = '', why = ''] = key.split('|');
      await this.emit({ system: HUB_EVENTS_SYSTEM }, { name: 'events.dropped', payload: { system, event, count, why } });
    }
  }

  /** Counts per event over a time range, summed across hubs (the admin page's numbers). */
  async counts(names: readonly QualifiedName[], from: number, to: number): Promise<Map<string, { count: number; dropped: number }>> {
    await this.flush();
    const out = new Map<string, { count: number; dropped: number }>();
    for (const name of names) {
      const rows = (await this.#deps.store.table('eventCounts').find({ where: { name, at: { gte: from, lt: to } }, limit: 10_000 })).items;
      out.set(name, rows.reduce((sum, row) => ({ count: sum.count + row.count, dropped: sum.dropped + row.dropped }), { count: 0, dropped: 0 }));
    }
    return out;
  }

  /** One stored event, when the viewer may see it (any, without a viewer). */
  async get(id: EventId, viewer?: EventViewer): Promise<(EventRecord & { readonly visibility: EventVisibility }) | undefined> {
    const record = await this.#deps.store.table('events').get(id);
    if (record === undefined) return undefined;
    const visibility: EventVisibility = viewer === undefined ? { visible: true } : await new AudienceJudge(this.#deps.store).visible(record, viewer);
    return visibility.visible ? { ...record, visibility } : undefined;
  }

  /**
   * A page of the log in seq order after `after`, of the names asked (all without), keeping what the viewer may see.
   * `next` is the seq to read after for the next page, absent at the end.
   */
  async page(query: { readonly after?: number; readonly names?: readonly QualifiedName[]; readonly limit: number; readonly viewer?: EventViewer; readonly tests?: boolean }): Promise<{ events: EventRecord[]; next?: number }> {
    const judge = new AudienceJudge(this.#deps.store);
    const read = await this.#deps.store.table('events').find({
      where: { seq: { gt: query.after ?? 0 }, ...(query.names === undefined ? {} : { name: { in: query.names } }) },
      order: [['seq', 'asc']], limit: query.limit,
    });
    const events: EventRecord[] = [];
    for (const record of read.items) {
      if (record.test === true && query.tests !== true) continue;
      if (query.viewer !== undefined && !(await judge.visible(record, query.viewer)).visible) continue;
      events.push(record);
    }
    const last = read.items.at(-1);
    return { events, ...(last === undefined || read.items.length < query.limit ? {} : { next: last.seq }) };
  }

  /** The newest seq stored (0 when the log is empty). */
  async head(): Promise<number> {
    return (await this.#deps.store.table('events').find({ order: [['seq', 'desc']], limit: 1 })).items[0]?.seq ?? 0;
  }
}

/** The person an audience names first (a person rule, the first named person, a record's owner). */
function ownerOf(aud: readonly StampedAudience[]): string | undefined {
  for (const rule of aud) {
    if (rule.kind === 'person') return rule.person;
    if (rule.kind === 'record' && rule.owner !== undefined) return rule.owner;
  }
  return undefined;
}
