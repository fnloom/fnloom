/**
 * Hub events systems subscribed to. A manifest lists the event types its implementation handles; the relay turns
 * the matching bus events into `SystemEvent`s and sends each to the connected systems that asked for it (`event`,
 * fire and forget: a system that fails to take one is logged, never retried).
 *
 * Record changes go their own way (`recordChanged`): each change to a stored type's record goes to the type's own
 * system, every connected instance of it, when the change came from anywhere else (`bySystem` is not that system), the
 * system's manifest says it takes them (`recordChanges`) and its link speaks protocol 2 or newer (an older SDK has no
 * such endpoint and is never sent one).
 *
 * Several hubs on the same data (replicas, an update beside the old version): a system is connected to one of them, and
 * what happens on another (a message it finishes, a run it settles, a record it saves) must still reach it. Each hub
 * hears its own bus and the events other hubs relayed (`remote`, `bus/relay.ts`; `SYSTEM_BUS_EVENTS` are among the
 * events that cross), and sends only to the systems connected to it. Every event is published on one hub's own bus, so
 * each connection hears it exactly once, from whichever hub it happened on.
 */
import type { Logger } from '@ayepi/log';
import {
  isHeardSystemStatus, isSettled, LINK_TOLERANT_PROTOCOL, splitName, type ChatMessage, type FnRecord, type MessageView, type QualifiedName, type RecordChange, type RunId, type SystemEvent,
  SystemName,
} from '@fnloom/core';
import type { EventBus, HubEventName } from '../bus.ts';
import { messageOf } from '../catalog/scope.ts';

/** A finished message as systems see it: its text parts joined. */
export function messageView(message: ChatMessage): MessageView {
  return {
    id: message.id,
    session: message.session,
    author: message.author,
    role: message.role,
    text: message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : part.type === 'mention' ? [part.label] : [])).join(''),
    ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
    replyAll: message.replyAll,
    createdAt: message.createdAt,
  };
}

/**
 * The `fns` event for a catalog change: `added` only the new fns, `changed` those saved again (a new version) or whose
 * availability moved (an owner turned off, a system gone), `removed` the ones gone.
 */
export function fnsEvent(event: { added: readonly QualifiedName[]; removed: readonly QualifiedName[]; fns: readonly FnRecord[]; updated?: readonly QualifiedName[] }): Extract<SystemEvent, { type: 'fns' }> {
  const updated = new Set(event.updated ?? []);
  const added = event.added.filter((name) => !updated.has(name));
  const gone = new Set([...added, ...event.removed]);
  const changed = [...new Set([...updated, ...event.fns.map((fn) => fn.name)])].filter((name) => !gone.has(name)).sort();
  return { type: 'fns', added, removed: [...event.removed], changed };
}

/** The bus events the relay turns into system events: they cross to other hubs on the same data (`crossHubEvents`). */
export const SYSTEM_BUS_EVENTS = ['message', 'run.notified', 'run.update', 'resources.changed', 'system.status', 'catalog.changed', 'record.changed'] as const satisfies readonly HubEventName[];

/** How many runs that notified are remembered until they settle. */
const NOTIFIED_REMEMBERED = 10_000;

/** An insertion-ordered set of run ids that forgets its oldest past a size. */
class RecentRuns {
  readonly #items = new Set<RunId>();
  readonly #size: number;

  constructor(size: number) {
    this.#size = size;
  }

  add(run: RunId): void {
    this.#items.delete(run);
    this.#items.add(run);
    for (const old of this.#items) {
      if (this.#items.size <= this.#size) { break; }
      this.#items.delete(old);
    }
  }

  has(run: RunId): boolean {
    return this.#items.has(run);
  }
}

/** The peer the relay calls on a connected system: `event` for subscribed events, `recordChanged` for record changes. */
export interface RelayPeer {
  call(endpoint: 'event', event: SystemEvent): Promise<unknown>;
  call(endpoint: 'recordChanged', change: RecordChange): Promise<unknown>;
}

/** The connected systems the relay sends to (the link service's), each with its peer and the link protocol it speaks. */
export interface RelayLinks {
  connected(): ReadonlyArray<{ readonly system: SystemName; readonly protocol?: number | undefined; readonly peer: RelayPeer }>;
}

/** Which event types a system's manifest subscribes to, and whether it takes record changes (the catalog's). */
export interface RelayCatalog {
  manifest(system: SystemName): Promise<{ readonly events: readonly string[]; readonly recordChanges?: true | undefined } | undefined>;
}

/** Relays subscribed hub events to systems. */
export class SystemEventRelay {
  readonly #links: RelayLinks;
  readonly #catalog: RelayCatalog;
  readonly #log: Logger;
  readonly #stops: Array<() => void> = [];
  /** Runs that (or under which a run) sent their person a notice, newest kept. */
  readonly #notified = new RecentRuns(NOTIFIED_REMEMBERED);

  /**
   * `bus` is this hub's own; `remote` the events other hubs on the same data published (absent: one hub). Both are
   * heard, and each event goes only to the systems connected to this hub.
   */
  constructor(options: { bus: EventBus; remote?: Pick<EventBus, 'subscribe'> | undefined; links: RelayLinks; catalog: RelayCatalog; log: Logger }) {
    this.#links = options.links;
    this.#catalog = options.catalog;
    this.#log = options.log;
    for (const bus of options.remote === undefined ? [options.bus] : [options.bus, options.remote]) { this.#listen(bus); }
  }

  /** Follow one bus's events (this hub's or the other hubs'). */
  #listen(bus: Pick<EventBus, 'subscribe'>): void {
    this.#stops.push(
      bus.subscribe('message', ({ message }) => { if (message.status === 'done') { this.send({ type: 'message', message: messageView(message) }); } }),
      bus.subscribe('run.notified', ({ runs }) => { for (const run of runs) { this.#notified.add(run); } }),
      bus.subscribe('run.update', ({ run, fn, update }) => {
        // the update that settles a run says whether it, or a run under it, told its person something
        const settles = update.type === 'status' && isSettled(update.status);
        this.send({ type: 'run', run, fn, update, ...(settles ? { notified: this.#notified.has(run) } : {}) });
      }),
      bus.subscribe('resources.changed', ({ changes }) => { this.send({ type: 'resources', changes }); }),
      bus.subscribe('system.status', ({ system, status }) => {
        if (isHeardSystemStatus(status)) { this.send({ type: 'system', system, status }); }
      }),
      bus.subscribe('catalog.changed', (event) => {
        const fns = fnsEvent(event);
        if (fns.added.length + fns.removed.length + fns.changed.length > 0) { this.send(fns); }
      }),
      bus.subscribe('record.changed', ({ change }) => { this.recordChanged(change); }),
    );
  }

  /**
   * Send a record change to its type's own system, unless that system made it: each connected instance that speaks link
   * protocol 2 or newer, when its manifest takes record changes (`recordChanges`).
   */
  recordChanged(change: RecordChange): void {
    const owner = splitName(change.type).system;
    if (change.bySystem === owner) { return; }
    const to = this.#links.connected().filter((connection) => connection.system === owner && (connection.protocol ?? LINK_TOLERANT_PROTOCOL) >= LINK_TOLERANT_PROTOCOL);
    if (to.length === 0) { return; }
    void this.#catalog.manifest(SystemName.parse(owner)).then(async (manifest) => {
      if (manifest?.recordChanges !== true) { return; }
      await Promise.all(to.map(async (connection) => {
        try {
          await connection.peer.call('recordChanged', change);
        } catch (error) {
          this.#log.warn('link.record-change.failed', { system: connection.system, type: change.type, record: change.id, error: messageOf(error) });
        }
      }));
    }).catch((error: unknown) => { this.#log.warn('link.record-change.failed', { system: owner, type: change.type, record: change.id, error: messageOf(error) }); });
  }

  /** Send an event to every connected system that subscribed to its type. */
  send(event: SystemEvent): void {
    void Promise.all(this.#links.connected().map(async (connection) => {
      const manifest = await this.#catalog.manifest(connection.system);
      if (manifest?.events.includes(event.type) !== true) { return; }
      try {
        await connection.peer.call('event', event);
      } catch (error) {
        this.#log.warn('link.event.failed', { system: connection.system, type: event.type, error: messageOf(error) });
      }
    }));
  }

  /** Stop relaying. */
  stop(): void {
    for (const stop of this.#stops.splice(0)) { stop(); }
  }
}
