/**
 * A system's end of hub events: emitting its declared events (`ctx.emit`, `ctx.events.on`) and hearing the ones it
 * listens to (`on` handlers, `hubEvents` on the link).
 *
 * - **Old hubs.** A hub keeps events when its welcome names the `events` feature. Until a welcome says so, and on a
 *   hub that never does, every emit is a quiet no-op (`stored: false`, `why: 'no-events'`), logged once, and the hub
 *   is sent a manifest without anything about events (`manifestForHub` in `hub-compat.ts`): the `events` grant,
 *   `emits` and `listens`, which an older hub would refuse or drop.
 * - **Which are on.** Each declared event starts as its declaration's default; the hub says which are on after it takes
 *   the manifest and on every change (`eventsOn`).
 * - **Not granted yet.** A hub that refuses an emit because the system's live grants lack `events` (a new contract that
 *   adds it waits for an admin's review) is sent no more: emits are quiet no-ops (`why: 'not-granted'`), logged once,
 *   until the hub next says which events are on or welcomes the system again. A hub that knows grants says none are on
 *   until then, so this only catches a hub that doesn't.
 * - **Other consumers.** A batch from a consumer the implementation handles itself (`consumers`, the hook engine's
 *   `hooks`) goes to that handler whole.
 * - **Hearing.** Each batch the hub pushes goes to the `on` handlers whose patterns match, in order. An event id
 *   already handled in this process (the last 1,000 per consumer) is skipped, so a re-delivery after a lost answer
 *   doesn't run twice here; a handler that throws makes the whole batch fail, and the hub sends it again (at least once).
 */
import { ApiError } from '@ayepi/core';
import { EVENTS_FEATURE, EVENT_BATCH_MAX, matchesEventPattern, qualify, type EmitEvent, type EventId, type EventView, type HubEventsBatch, type RunId } from '@fnloom/core';
import type { EmitOptions, EmitOutcome, EventEmits, SystemCtx } from '../ctx.ts';
import { listenPattern, listenType, type AnyEventDef, type EventRef, type ListenEntry, type ListenEvent } from '../event.ts';
import { encodeValue, parseValue, type GinType } from '../gin.ts';
import type { HubAccess } from './link.ts';
import type { ScopedLog } from './log.ts';

/** How many handled event ids each consumer remembers. */
const REMEMBERED = 1_000;

/** What the system's events are made from. */
export interface SystemEventsOptions {
  readonly system: string;
  /** The contract's declared events, by local name. */
  readonly declared: Readonly<Record<string, AnyEventDef>>;
  /** What the contract listens to: patterns, refs and kit events (`ListenEntry`). */
  readonly listens: readonly ListenEntry[];
  /** The implementation's `on` handlers, by pattern. */
  readonly handlers: Readonly<Record<string, ((event: ListenEvent, ctx: SystemCtx) => Promise<void>) | undefined>>;
  /** The implementation's handlers of other consumers the hub keeps for it (`hooks`), by consumer id. */
  readonly consumers?: Readonly<Record<string, ((batch: HubEventsBatch, ctx: SystemCtx) => Promise<void>) | undefined>>;
  readonly hub: HubAccess;
  readonly log: ScopedLog;
}

/** A system's events: what it may emit now, its emits, and its deliveries. */
export class SystemEvents {
  readonly #o: SystemEventsOptions;
  /** The hub's features from its last welcome; undefined before one (emits wait for nothing: they are no-ops then). */
  #features: ReadonlySet<string> | undefined;
  readonly #on: Set<string>;
  readonly #handled = new Map<string, string[]>();
  /** Each pattern listened to, with the type its handler's payload is read with (none: handed as it came). */
  readonly #listens: ReadonlyArray<{ readonly pattern: string; readonly type: GinType | undefined }>;
  #warned = false;
  /** The hub refused an emit for want of the `events` grant: none are sent until it says which are on again. */
  #refused = false;

  constructor(options: SystemEventsOptions) {
    this.#o = options;
    this.#on = new Set(Object.entries(options.declared).filter(([, def]) => def.default !== 'off').map(([name]) => name));
    const patterns = [...new Set(options.listens.map(listenPattern))];
    this.#listens = patterns.map((pattern) => ({ pattern, type: listenType(options.listens, options.system, options.declared, pattern) }));
    for (const pattern of patterns) {
      if (options.handlers[pattern] === undefined) options.log.warn('events.listen.no-handler', { pattern, hint: `add on: { '${pattern}': async (event, ctx) => { … } } to the implementation` });
    }
  }

  /** The hub welcomed the system: whether it keeps events. */
  welcomed(features: readonly string[] | undefined): void {
    this.#features = new Set(features ?? []);
    this.#refused = false;
    if (!this.hubHasEvents() && Object.keys(this.#o.declared).length + this.#o.listens.length > 0 && !this.#warned) {
      this.#warned = true;
      this.#o.log.info('events.hub-has-none', { hint: 'this hub has no events: emits are no-ops and on handlers are never called until it is updated' });
    }
  }

  /** Whether the hub this system is welcomed by keeps events. */
  hubHasEvents(): boolean {
    return this.#features?.has(EVENTS_FEATURE) === true;
  }

  /** The hub said which declared events are on. */
  setOn(on: readonly string[]): void {
    this.#refused = false;
    this.#on.clear();
    for (const name of on) if (Object.hasOwn(this.#o.declared, name)) this.#on.add(name);
  }

  /** A declared event's local name, from its ref or name (own system only); throws for anything else. */
  #local(event: EventRef | string): string {
    const name = typeof event === 'string' ? event : event.name;
    const prefix = `${this.#o.system}/`;
    const local = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    if (!Object.hasOwn(this.#o.declared, local)) throw new Error(`${this.#o.system} doesn't declare the event ${name}: add it to the contract's events (event({ … })) before emitting it.`);
    return local;
  }

  /** Whether an event is declared, the hub keeps events, and it is on. */
  isOn(event: EventRef | string): boolean {
    const name = typeof event === 'string' ? event : event.name;
    const prefix = `${this.#o.system}/`;
    const local = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    return Object.hasOwn(this.#o.declared, local) && this.hubHasEvents() && !this.#refused && this.#on.has(local);
  }

  /** Emit one event, from a run (`run`) or the system itself. */
  async emit(event: EventRef | string, payload: unknown, options: EmitOptions = {}, run?: RunId, signal?: AbortSignal): Promise<EmitOutcome> {
    const local = this.#local(event);
    const def = this.#o.declared[local];
    if (def === undefined) throw new Error(`${this.#o.system} doesn't declare ${local}`);
    // a payload that doesn't fit is the system's bug: said at once, wherever it runs
    const wire = encodeValue(def.payload, payload);
    if (typeof wire !== 'object' || wire === null || Array.isArray(wire)) throw new Error(`${qualify(this.#o.system, local)}: the payload must be an object`);
    if (!this.hubHasEvents()) return { stored: false, why: 'no-events' };
    if (!this.#on.has(local)) return { stored: false, why: 'off' };
    if (this.#refused) return { stored: false, why: 'not-granted' };
    const body: EmitEvent = {
      name: local, payload: wire,
      ...(run === undefined ? {} : { run }),
      ...(options.cause === undefined ? {} : { cause: options.cause }),
      ...(options.subjectKey === undefined ? {} : { subjectKey: options.subjectKey }),
      ...(options.dedupe === undefined ? {} : { dedupe: options.dedupe }),
    };
    const link = await this.#o.hub.ready(signal);
    let answer;
    try {
      answer = await link.call('emitEvents', { events: [body] }, signal === undefined ? {} : { signal });
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'NOT_GRANTED')) throw error;
      this.#notGranted(local);
      return { stored: false, why: 'not-granted' };
    }
    const result = answer.results[0];
    if (result === undefined) return { stored: false };
    return { stored: result.stored, ...(result.id === undefined ? {} : { id: result.id }), ...(result.why === undefined ? {} : { why: result.why }) };
  }

  /**
   * The hub refused an emit for want of the `events` grant (its new contract waits for review): every emit would be one
   * more refusal, so none are sent until the hub says which are on again; said once (emits already on their way when it
   * came don't say it again).
   */
  #notGranted(local: string): void {
    if (!this.#refused) this.#o.log.warn('events.not-granted', { event: qualify(this.#o.system, local), hint: 'the hub has not granted this system events yet (a new contract may be waiting for review by an admin): emits are skipped until the hub says which are on again' });
    this.#refused = true;
  }

  /** `ctx.emit` and `ctx.events` for the system's context, or a run's. */
  emitter(run?: RunId, signal?: AbortSignal): EventEmits {
    const emit = (event: EventRef | string, payload: unknown, options?: EmitOptions): Promise<EmitOutcome> => this.emit(event, payload, options, run, signal);
    return { emit, events: { on: (event: EventRef | string) => this.isOn(event) } };
  }

  /** Hand a batch the hub pushed to the `on` handlers it matches; throws (so the hub sends it again) when one fails. */
  async deliver(batch: HubEventsBatch, ctx: SystemCtx): Promise<void> {
    if (batch.events.length > EVENT_BATCH_MAX) throw new Error(`a batch holds at most ${String(EVENT_BATCH_MAX)} events`);
    // a consumer the hub keeps for the system beside its own (the hook engine's): its handler takes the batch whole
    const consumer = this.#o.consumers?.[batch.consumer];
    if (consumer !== undefined) { await consumer(batch, ctx); return; }
    for (const event of batch.events) {
      if (this.#seen(batch.consumer, event.id)) continue;
      for (const { pattern, type } of this.#listens) {
        if (!matchesEventPattern(pattern, event.name, event.family)) continue;
        const handler = this.#o.handlers[pattern];
        if (handler !== undefined) await handler(this.#typed(event, pattern, type), ctx);
      }
      this.#remember(batch.consumer, event.id);
    }
  }

  /**
   * The event as a handler typed by its pattern hears it: the payload read with that type (dates as `Date`), or
   * `undefined` when it doesn't fit (an emitter whose type changed, logged), so one stale listener never blocks the
   * batch. Without a type, the payload as it came.
   */
  #typed(event: EventView, pattern: string, type: GinType | undefined): ListenEvent {
    if (type === undefined || event.payload === undefined) return event;
    try {
      return { ...event, payload: parseValue(type, event.payload) };
    } catch (error) {
      this.#o.log.warn('events.listen.payload-mismatch', { pattern, event: event.name, id: event.id, error: error instanceof Error ? error.message : String(error) });
      const { payload: _payload, ...rest } = event;
      return { ...rest, payload: undefined };
    }
  }

  #seen(consumer: string, id: EventId): boolean {
    return this.#handled.get(consumer)?.includes(id) === true;
  }

  #remember(consumer: string, id: EventId): void {
    const ids = this.#handled.get(consumer) ?? [];
    ids.push(id);
    if (ids.length > REMEMBERED) ids.splice(0, ids.length - REMEMBERED);
    this.#handled.set(consumer, ids);
  }
}

/** `ctx.emit` and `ctx.events` where there is no hub to emit to (a hand-made context): no-ops, events all off. */
export const NO_EVENTS: EventEmits = {
  emit: () => Promise.resolve<EmitOutcome>({ stored: false, why: 'no-events' }),
  events: { on: () => false },
};

