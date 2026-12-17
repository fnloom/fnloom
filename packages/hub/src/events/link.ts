/**
 * Hub events over the system link.
 *
 * - **`emitEvents`** (the `events` grant): a system's batch of emits, each through `EventService.emit` with the source
 *   the link says (its system and instance) and the run's person and chat (refused, `not-yours`, unless the run is this
 *   instance's and still acting). Emits are answered, never refused for being off; an undeclared event or another's run
 *   is also recorded as a refusal (`effects`), like any call past what a system declared.
 * - **`hubEvents`** (hub → system): each system whose contract `listens` gets a durable consumer, `system:<name>`, which
 *   pushes the events it may see to one connected instance (never a worker replica, never over protocol 1). A system
 *   that isn't connected pauses its consumer, keeping its cursor; it catches up when it connects, up to the retention.
 * - **`eventsOn`** (hub → system): which of its declared events are on, sent after its contract is imported, when it
 *   connects, and whenever an admin changes one. Only a system whose contract declares events is sent it (only an SDK
 *   that knows events declares any). None are on while its live (reviewed) grants lack `events`: a new contract that
 *   adds the grant waits for an admin's review, and until then its emits would only be refused, one refusal each
 *   (enough of them pause the system). When the grants change (`capabilities.changed`: a review approved), the systems
 *   told are told again where it differs.
 */
import { spec } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { hubLinkSpec, instanceLabel, isSettled, LINK_TOLERANT_PROTOCOL, type EmitEvent, type EmitResult, type LinkSession, type Manifest, type SystemName } from '@fnloom/core';
import type { Catalog } from '../catalog/index.ts';
import { runIsOf } from '../execution/link-handlers.ts';
import type { LinkService, SystemConnection } from '../link/index.ts';
import type { SystemGrantGuard } from '../link/grants.ts';
import type { HubStore } from '../store/index.ts';
import type { EventCatalog } from './catalog.ts';
import { ConsumerPaused, type ConsumerHandle, type EventConsumers } from './consumers.ts';
import type { EventService } from './service.ts';

/** The slice of the hub link this module answers. */
export const EVENTS_LINK_SPEC = spec({ endpoints: { emitEvents: hubLinkSpec.endpoints.emitEvents } });

/** What the link handler reads and does, each looked up when a call arrives. */
export interface EventsLinkDeps {
  readonly store: () => HubStore;
  readonly service: () => EventService;
  readonly grants: () => Pick<SystemGrantGuard, 'refused'>;
}

/** One emit from a system: its run checked, then emitted as its own. */
async function emitOne(deps: EventsLinkDeps, link: LinkSession, emit: EmitEvent): Promise<EmitResult> {
  if (emit.run !== undefined) {
    const run = await deps.store().table('runs').get(emit.run);
    if (run === undefined || !runIsOf(run, link) || isSettled(run.status)) {
      await deps.grants().refused(link, { rule: 'effects', attempt: `emit ${emit.name}`, detail: `run ${emit.run} is not ${instanceLabel(link)}'s, or has settled`, run: emit.run });
      return { stored: false, why: 'not-yours', problem: `run ${emit.run} is not ${instanceLabel(link)}'s, or has settled` };
    }
  }
  const done = await deps.service().emit(
    { system: link.system, instance: link.instance, ...(emit.run === undefined ? {} : { run: emit.run }) },
    {
      name: emit.name, payload: emit.payload,
      ...(emit.cause === undefined ? {} : { cause: emit.cause }),
      ...(emit.subjectKey === undefined ? {} : { subjectKey: emit.subjectKey }),
      ...(emit.dedupe === undefined ? {} : { dedupe: emit.dedupe }),
    },
  );
  if (done.why === 'undeclared') {
    await deps.grants().refused(link, { rule: 'effects', attempt: `emit ${emit.name}`, detail: done.problem ?? `${emit.name} is not declared` });
  }
  return {
    stored: done.stored,
    ...(done.id === undefined ? {} : { id: done.id }),
    ...(done.why === undefined ? {} : { why: done.why }),
    ...(done.problem === undefined ? {} : { problem: done.problem }),
  };
}

/** The link plugin for `emitEvents`. */
export function eventsLinkPlugin(deps: EventsLinkDeps) {
  return plugin({ name: 'link.events', spec: EVENTS_LINK_SPEC }).handlers(() => ({
    emitEvents: async ({ data, link }) => {
      const results: EmitResult[] = [];
      // one at a time, in order: a batch's events keep the order the system emitted them in
      for (const emit of data.events) results.push(await emitOne(deps, link, emit));
      return { results };
    },
  }));
}

/** What the system listeners read. */
export interface SystemListenersDeps {
  readonly links: () => Pick<LinkService, 'connections' | 'connected'>;
  readonly catalog: () => Pick<Catalog, 'manifest'>;
  readonly events: () => EventCatalog;
  readonly consumers: () => EventConsumers;
  /** The system's live (reviewed) grants: none of its events are on without `events`. Absent: every system has it. */
  readonly grants?: () => Pick<SystemGrantGuard, 'grants'>;
  readonly log: { warn(key: string, fields?: Record<string, unknown>): void };
}

/** The connected instance a system's events go to: an ordinary instance on a protocol that has `hubEvents`. */
function listenerOf(connections: readonly SystemConnection[]): SystemConnection | undefined {
  return connections.find((connection) => connection.role !== 'worker' && (connection.protocol ?? LINK_TOLERANT_PROTOCOL) >= LINK_TOLERANT_PROTOCOL);
}

/** Each listening system's durable consumer, and telling systems which of their events are on. */
export class SystemListeners {
  readonly #deps: SystemListenersDeps;
  readonly #consumers = new Map<string, { handle: ConsumerHandle; filter: string }>();
  /** What each system that declares events was last told is on (`eventsOn`), to tell again when its grants change. */
  readonly #told = new Map<SystemName, string>();

  constructor(deps: SystemListenersDeps) {
    this.#deps = deps;
  }

  /** A system's contract changed (or it connected): its consumer matches what it listens to, and it hears what is on. */
  async contractChanged(system: SystemName): Promise<void> {
    const manifest = await this.#deps.catalog().manifest(system);
    if (manifest === undefined) return;
    await this.#deps.events().syncSystem(system, true);
    this.#consume(system, manifest);
    await this.tellOn(system, manifest);
  }

  /** A system connected or went away: its consumer wakes (and catches up), or pauses on its own. */
  async connected(system: SystemName, connected: boolean): Promise<void> {
    if (!connected) return;
    const manifest = await this.#deps.catalog().manifest(system);
    if (manifest === undefined) return;
    this.#consume(system, manifest);
    this.#consumers.get(system)?.handle.poke();
    await this.tellOn(system, manifest);
  }

  /** Which of a system's declared events are on for it: none while its live grants lack `events`. */
  async #onFor(system: SystemName): Promise<string[]> {
    const grants = this.#deps.grants === undefined ? undefined : await this.#deps.grants().grants(system);
    if (grants !== undefined && !grants.hub.includes('events')) return [];
    return [...await this.#deps.events().onNames(system)];
  }

  /** The hub's grants changed (a review approved, declined or dropped): tell each system told before, where it differs. */
  async regranted(): Promise<void> {
    for (const [system, before] of [...this.#told]) {
      const on = await this.#onFor(system);
      if (JSON.stringify(on) !== before) await this.tellOn(system);
    }
  }

  /** Tell a system's connected instances which of its declared events are on. */
  async tellOn(system: SystemName, known?: Manifest): Promise<void> {
    const manifest = known ?? await this.#deps.catalog().manifest(system);
    if ((manifest?.emits ?? []).length === 0) { this.#told.delete(system); return; }
    const on = await this.#onFor(system);
    this.#told.set(system, JSON.stringify(on));
    for (const connection of this.#deps.links().connections(system)) {
      if ((connection.protocol ?? LINK_TOLERANT_PROTOCOL) < LINK_TOLERANT_PROTOCOL) continue;
      try {
        await connection.peer.call('eventsOn', { on });
      } catch (error) {
        this.#deps.log.warn('events.on.tell-failed', { system, instance: connection.instance, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /** Register (or keep, or drop) a system's consumer to match its contract's `listens`. */
  #consume(system: SystemName, manifest: Manifest): void {
    const listens = manifest.listens ?? [];
    const filter = JSON.stringify(listens);
    const had = this.#consumers.get(system);
    if (had?.filter === filter) return;
    if (had !== undefined) { void had.handle.stop(); this.#consumers.delete(system); }
    if (listens.length === 0) return;
    const data = manifest.grants?.hub.includes('data') === true;
    const handle = this.#deps.consumers().register({
      id: `system:${system}`, kind: 'system', filter: listens,
      visible: async (event, judge) => {
        const row = await judge.consumerRow(`system:${system}`);
        return judge.visible(event, { kind: 'system', system, data, personal: new Set(row?.personal ?? []) });
      },
      handle: async (events) => {
        const connection = listenerOf(this.#deps.links().connections(system));
        if (connection === undefined) throw new ConsumerPaused(`${system} is not connected`);
        await connection.peer.call('hubEvents', { consumer: `system:${system}`, events: [...events] });
      },
    });
    this.#consumers.set(system, { handle, filter });
  }

  async stop(): Promise<void> {
    await Promise.all([...this.#consumers.values()].map(({ handle }) => handle.stop()));
    this.#consumers.clear();
  }
}

