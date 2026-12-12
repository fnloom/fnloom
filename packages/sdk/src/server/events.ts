/**
 * A system's end of hub events: emitting its declared events (`ctx.emit`, `ctx.events.on`) and hearing the ones it
 * listens to (`on` handlers, `hubEvents` on the link).
 *
 * - **Old hubs.** A hub keeps events when its welcome names the `events` feature. Until a welcome says so, and on a
 *   hub that never does, every emit is a quiet no-op (`stored: false`, `why: 'no-events'`), logged once, and the hub
 *   is sent a manifest without anything about events (`manifestForHub`): the `events` grant, `emits` and `listens`,
 *   which an older hub would refuse or drop.
 * - **Which are on.** Each declared event starts as its declaration's default; the hub says which are on after it takes
 *   the manifest and on every change (`eventsOn`).
 * - **Hearing.** Each batch the hub pushes goes to the `on` handlers whose patterns match, in order. An event id
 *   already handled in this process (the last 1,000 per consumer) is skipped, so a re-delivery after a lost answer
 *   doesn't run twice here; a handler that throws makes the whole batch fail, and the hub sends it again (at least once).
 */
import { EVENTS_FEATURE, EVENT_BATCH_MAX, matchesEventPattern, qualify, type EmitEvent, type EventId, type EventView, type HubEventsBatch, type Manifest, type RunId } from '@fnloom/core';
import type { EmitOptions, EmitOutcome, EventEmits, SystemCtx } from '../ctx.ts';
import type { AnyEventDef, EventRef } from '../event.ts';
import { encodeValue } from '../gin.ts';
import type { HubAccess } from './link.ts';
import type { ScopedLog } from './log.ts';

/** How many handled event ids each consumer remembers. */
const REMEMBERED = 1_000;

/** What the system's events are made from. */
export interface SystemEventsOptions {
  readonly system: string;
  /** The contract's declared events, by local name. */
  readonly declared: Readonly<Record<string, AnyEventDef>>;
  /** The patterns the contract listens to. */
  readonly listens: readonly string[];
  /** The implementation's `on` handlers, by pattern. */
  readonly handlers: Readonly<Record<string, ((event: EventView, ctx: SystemCtx) => Promise<void>) | undefined>>;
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
  #warned = false;

  constructor(options: SystemEventsOptions) {
    this.#o = options;
    this.#on = new Set(Object.entries(options.declared).filter(([, def]) => def.default !== 'off').map(([name]) => name));
    for (const pattern of options.listens) {
      if (options.handlers[pattern] === undefined) options.log.warn('events.listen.no-handler', { pattern, hint: `add on: { '${pattern}': async (event, ctx) => { … } } to the implementation` });
    }
  }

  /** The hub welcomed the system: whether it keeps events. */
  welcomed(features: readonly string[] | undefined): void {
    this.#features = new Set(features ?? []);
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
    return Object.hasOwn(this.#o.declared, local) && this.hubHasEvents() && this.#on.has(local);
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
    const body: EmitEvent = {
      name: local, payload: wire,
      ...(run === undefined ? {} : { run }),
      ...(options.cause === undefined ? {} : { cause: options.cause }),
      ...(options.subjectKey === undefined ? {} : { subjectKey: options.subjectKey }),
      ...(options.dedupe === undefined ? {} : { dedupe: options.dedupe }),
    };
    const link = await this.#o.hub.ready(signal);
    const answer = await link.call('emitEvents', { events: [body] }, signal === undefined ? {} : { signal });
    const result = answer.results[0];
    if (result === undefined) return { stored: false };
    return { stored: result.stored, ...(result.id === undefined ? {} : { id: result.id }), ...(result.why === undefined ? {} : { why: result.why }) };
  }

  /** `ctx.emit` and `ctx.events` for the system's context, or a run's. */
  emitter(run?: RunId, signal?: AbortSignal): EventEmits {
    const emit = (event: EventRef | string, payload: unknown, options?: EmitOptions): Promise<EmitOutcome> => this.emit(event, payload, options, run, signal);
    return { emit, events: { on: (event) => this.isOn(event) } };
  }

  /** Hand a batch the hub pushed to the `on` handlers it matches; throws (so the hub sends it again) when one fails. */
  async deliver(batch: HubEventsBatch, ctx: SystemCtx): Promise<void> {
    if (batch.events.length > EVENT_BATCH_MAX) throw new Error(`a batch holds at most ${String(EVENT_BATCH_MAX)} events`);
    for (const event of batch.events) {
      if (this.#seen(batch.consumer, event.id)) continue;
      for (const pattern of this.#o.listens) {
        if (!matchesEventPattern(pattern, event.name, event.family)) continue;
        const handler = this.#o.handlers[pattern];
        if (handler !== undefined) await handler(event, ctx);
      }
      this.#remember(batch.consumer, event.id);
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

/**
 * The manifest as a hub of these features takes it: one without events gets nothing about them (the `events` grant
 * an older hub's grants schema refuses, and `emits` and `listens`, which it would drop anyway).
 */
export function manifestForHub(manifest: Manifest, features: readonly string[] | undefined): Manifest {
  if (features?.includes(EVENTS_FEATURE) === true) return manifest;
  const { emits: _emits, listens: _listens, ...rest } = manifest;
  const hub = rest.grants?.hub;
  if (hub === undefined || !hub.includes('events')) return rest;
  return { ...rest, grants: { ...rest.grants, hub: hub.filter((capability) => capability !== 'events') } };
}

