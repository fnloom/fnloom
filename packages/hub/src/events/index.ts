/**
 * The hub's events module: the ordered log every hub on the data shares, its catalog with the admin's switches,
 * durable at-least-once consumers, audience judged at read and delivery time, the rate caps and retention.
 *
 * Where the next pieces plug in:
 * - **Native emitters and record events** (the bus bridge, record events in the record's own transaction): emit through
 *   `service.emit({ system: 'hub', actor }, { name, payload })` with the declarations of `NATIVE_EVENTS`; record events
 *   are written into the catalog with `catalog.declare(system, decls, 'record')` and emitted with `{ store: tx,
 *   afterCommit }` so the log holds them exactly when the change commits.
 * - **The admin API and pages**: `catalog.list`/`update`/`setEnabled`/`setSystemEnabled` (each reported as
 *   `hub/events.setting_changed`, and the system told which of its events are on), `service.page`/`get`/`counts` with an
 *   `EventViewer` for a person's own view, and the `eventConsumers` rows for the listeners page. A personal payload
 *   behind "Show details" is the admin API's to audit.
 * - **Triggers** (`triggers.ts`): one consumer, `triggers`, whose `visible` asks the judge as each trigger's owner
 *   (`{ kind: 'person', scope, groups }`) and which tells the triggers system which triggers each event is for (and
 *   which are stale). The runs the system starts carry their cause (`startRun`'s `cause`, kept on the turn), which
 *   `runCauseOf` reads for `EventServiceDeps.runCause`, so events they cause are stamped with depth and trigger.
 * - **Search and embedding**: `service.onStored` hears every stored event after its commit (index it), and the
 *   retention sweep's `removed` hook takes the ids it deletes (drop their text and vectors).
 * - **Agent fns**: `service.page`/`get` with the asker's viewer, `catalog.list` for the catalog fn.
 */
import { splitName, SystemName, type JsonObject } from '@fnloom/core';
import { NamedLeases } from '../updates/ownership.ts';
import type { ScheduledJob } from '../jobs/index.ts';
import type { ModuleFactory } from '../boot/index.ts';
import { HUB_INFO } from '../boot/info.ts';
import { dataStep, HUB_DATA_STEPS, runDataSteps } from '../store/data-steps.ts';
import { catalogStoredEvents, EventCatalog, HUB_EVENTS_SYSTEM } from './catalog.ts';
import { EventConsumers } from './consumers.ts';
import { eventsLinkPlugin, SystemListeners } from './link.ts';
import { sweepEvents } from './retention.ts';
import { EventService, raiseSeqFloor } from './service.ts';
import { runCauseOf, TriggerListeners } from './triggers.ts';

export { AudienceJudge, type EventViewer, type EventVisibility } from './audience.ts';
export { EventCatalog, HUB_EVENTS_SYSTEM, catalogStoredEvents, defaultSettings, typeHashOf, type CatalogEntry, type EventSettingChange } from './catalog.ts';
export { ConsumerPaused, EventConsumers, type ConsumerHandle, type ConsumerSpec, type StepResult } from './consumers.ts';
export { EventRateGate } from './rate.ts';
export { sweepEvents, type SweepReport } from './retention.ts';
export { EventService, raiseSeqFloor, SEQ_KEY, type EmitDone, type EmitSource, type HubEmit, type RunCause } from './service.ts';
export { SystemListeners, eventsLinkPlugin, EVENTS_LINK_SPEC } from './link.ts';
export { runCauseOf, TriggerListeners, type ListeningTrigger, type TriggerListenersDeps } from './triggers.ts';

/** The events module's services (`HubServices.events`). */
export interface EventsServices {
  readonly service: EventService;
  readonly catalog: EventCatalog;
  readonly consumers: EventConsumers;
  readonly systems: SystemListeners;
  /** The trigger engine's one consumer and the triggers it delivers to. */
  readonly triggers: TriggerListeners;
  /** Its scheduled jobs (retention, hourly), which the hub runs once across the hubs on the data. */
  jobs(): ScheduledJob[];
}

/** How often retention runs (ms). */
const RETENTION_EVERY = 3_600_000;

/** The events module. */
export const eventsModule: ModuleFactory<'events'> = (context) => {
  const { hub } = context;
  const boot = context.hubHost?.boot ?? `hub-${String(process.pid)}`;
  const kv = (context.jobQueue ?? hub.store.ports).work.store;
  const leases = context.hubHost === undefined ? undefined : new NamedLeases(kv, boot, context.hubHost.lease);
  // the hub's own events the module emits (its settings changed, a consumer behind); `service` is made just below
  const emitHub = async (name: string, payload: JsonObject): Promise<void> => {
    await service.emit({ system: HUB_EVENTS_SYSTEM }, { name, payload });
  };
  const catalog = new EventCatalog({
    store: hub.store, clock: hub.clock, log: hub.log,
    manifest: (system) => hub.catalog.manifest(system),
    changed: (change) => {
      void emitHub('events.setting_changed', { event: change.event, setting: change.setting, by: change.by, from: change.from, to: change.to });
      if (change.setting === 'enabled') {
        const system = SystemName.safeParse(splitName(change.event).system);
        if (system.success) void systems.tellOn(system.data);
      }
    },
  });
  const service = new EventService({
    store: hub.store, bus: hub.bus, clock: hub.clock, log: hub.log, catalog, boot,
    keepsAudit: () => hub.capabilities.has('audit.systems'),
    check: (system, type, value) => hub.catalog.check(system, type, value),
    runCause: (run) => runCauseOf(hub.store, run),
  });
  const consumers = new EventConsumers({
    store: hub.store, clock: hub.clock, log: hub.log, ...(leases === undefined ? {} : { leases }),
    behind: (report) => emitHub('consumer.behind', { ...report }),
  });
  const systems = new SystemListeners({
    links: () => hub.link.connections, catalog: () => hub.catalog, events: () => catalog, consumers: () => consumers, log: hub.log,
  });
  const triggers = new TriggerListeners({
    store: () => hub.store, links: () => hub.link.connections, events: () => catalog, consumers: () => consumers, log: hub.log,
    owner: async (fn) => { try { return (await hub.access.sharing({ kind: 'fn', fn })).owner; } catch { return undefined; } },
    scope: (actor) => hub.access.scope(actor),
  });
  const stops: Array<() => void> = [];
  const jobs = (): ScheduledJob[] => [{
    name: 'events.retention', every: RETENTION_EVERY, onHold: 'handoff',
    run: async (signal) => {
      await sweepEvents({
        store: hub.store, clock: hub.clock, log: hub.log,
        lost: (consumer, lost) => emitHub('consumer.behind', { consumer: consumer.id, kind: consumer.kind, lag: 0, age: 0, lost, why: 'retention removed events it had not read' }),
      }, signal);
    },
  }];
  return {
    services: { service, catalog, consumers, systems, triggers, jobs },
    hooks: {
      work: {
        up: async () => {
          // the catalog after a new version (its native events), and the seq counter never behind the log
          await runDataSteps(hub.store, hub.log, [
            dataStep(HUB_DATA_STEPS.eventsCatalog, () => catalogStoredEvents(hub.store, catalog)),
            dataStep(HUB_DATA_STEPS.eventsSeqFloor, () => raiseSeqFloor(hub.store)),
          ], { version: HUB_INFO.version, clock: hub.clock });
          service.start();
          // a stored event (here, or on another hub on the data) wakes the consumers at once
          stops.push(hub.bus.subscribe('event', () => { consumers.poke(); }));
          if (context.remoteBus !== undefined) stops.push(context.remoteBus.subscribe('event', () => { consumers.poke(); }));
          stops.push(hub.bus.subscribe('system.contract', ({ system }) => systems.contractChanged(system)));
          // the triggers: read now, and again whenever one of the triggers system's fns comes, goes or changes
          stops.push(hub.bus.subscribe('catalog.changed', ({ added, removed, updated }) => { triggers.catalogChanged([...added, ...removed, ...(updated ?? [])]); }));
          await triggers.refresh();
          consumers.start();
        },
        pre: async () => {
          for (const stop of stops.splice(0)) stop();
          await systems.stop();
          await triggers.stop();
          await consumers.stop();
          await service.stop();
          await leases?.releaseAll();
        },
      },
      links: {
        up: () => {
          stops.push(hub.link.connections.onChange((change) => { void systems.connected(change.system, change.connected); triggers.connected(change.system, change.connected); }));
          return Promise.resolve();
        },
      },
    },
    linkPlugins: [eventsLinkPlugin({ store: () => hub.store, service: () => hub.events.service, grants: () => hub.link.grants })],
  };
};
