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
 * - **Hooks** (`hooks.ts`): one consumer, `hooks`, whose `visible` asks the judge as each hook's owner
 *   (`{ kind: 'person', scope, groups }`) and which tells the hooks system which hooks each event is for (and
 *   which are stale). The runs the system starts carry their cause (`startRun`'s `cause`, kept on the turn), which
 *   `runCauseOf` reads for `EventServiceDeps.runCause`, so events they cause are stamped with depth and hook.
 * - **Search and embedding** (`search.ts`, `EventIndex`): `service.onStored` hears every stored event after its commit
 *   and indexes it (words for all; vectors in the background lane for types that declare `search.embed`, personal ones
 *   only by a local embedder unless the admin allows a cloud one, screened again before every embedding); the
 *   retention sweep's `removed` hook drops their text and vectors; the catalog's types are indexed too (`eventType`).
 * - **Agent fns**: `service.page`/`get` with the asker's viewer, `catalog.list` for the catalog fn.
 */
import { splitName, SystemName, type JsonObject, type QualifiedName } from '@fnloom/core';
import { NamedLeases } from '../updates/ownership.ts';
import type { ScheduledJob } from '../jobs/index.ts';
import type { ModuleFactory } from '../boot/index.ts';
import { HUB_INFO } from '../boot/info.ts';
import { dataStep, HUB_DATA_STEPS, runDataSteps } from '../store/data-steps.ts';
import { catalogStoredEvents, EventCatalog, HUB_EVENTS_SYSTEM } from './catalog.ts';
import { EventConsumers, pokedEvent } from './consumers.ts';
import { eventsLinkPlugin, SystemListeners } from './link.ts';
import { sweepEvents } from './retention.ts';
import { EventService, raiseSeqFloor } from './service.ts';
import { runCauseOf, HookListeners } from './hooks.ts';
import { EventsAdmin, readEventsSettings } from './admin.ts';
import { NativeEventBridge } from './native.ts';
import { RecordEvents, recordEventDecls } from './records.ts';
import { allRows } from '../store/rows.ts';
import { EventIndex } from './search.ts';
import { WebhookEndpoints } from './webhooks.ts';
import { observeEvent } from '../telemetry/instrument.ts';

export { AudienceJudge, type EventViewer, type EventVisibility } from './audience.ts';
export { EventCatalog, HUB_EVENTS_SYSTEM, catalogStoredEvents, defaultSettings, typeHashOf, type CatalogEntry, type EventSettingChange } from './catalog.ts';
export { ConsumerPaused, EventConsumers, type ConsumerHandle, type ConsumerSpec, type StepResult } from './consumers.ts';
export { EventRateGate } from './rate.ts';
export { sweepEvents, type SweepReport } from './retention.ts';
export { EventService, raiseSeqFloor, SEQ_KEY, type EmitDone, type EmitSource, type HubEmit, type RunCause } from './service.ts';
export { SystemListeners, eventsLinkPlugin, EVENTS_LINK_SPEC } from './link.ts';
export { runCauseOf, HookListeners, type ListeningHook, type HookListenersDeps } from './hooks.ts';
export { EventsAdmin, logItem, readEventsSettings, withheldFrom, type EventsAsker } from './admin.ts';
export { NativeEventBridge, licenseEnding, LICENSE_WARN_DAYS } from './native.ts';
export { EventIndex, eventText, eventTypeText, isLocalEmbedder, nameWords, typeEmbeds } from './search.ts';
export { WebhookEndpoints, webhookTokenHash, type WebhookAnswer, type WebhookCall, type WebhookDeps } from './webhooks.ts';
export { RecordEvents, recordEventDecls, recordPayload, changedFields, isSyncedType, type RecordChangeIn, type RecordChangeBy, type StoredType } from './records.ts';

/** The events module's services (`HubServices.events`). */
export interface EventsServices {
  readonly service: EventService;
  readonly catalog: EventCatalog;
  readonly consumers: EventConsumers;
  readonly systems: SystemListeners;
  /** The hook engine's one consumer and the hooks it delivers to. */
  readonly hooks: HookListeners;
  /** Writes record events inside a record save's transaction, folding big calls (the data service's). */
  readonly records: RecordEvents;
  /** The admin API: the log, one event, the catalog and its switches, counts, consumers, settings, the tail. */
  readonly admin: EventsAdmin;
  /** Events in the hub's index: words for every one, vectors where declared, searched by audience; the catalog's types too. */
  readonly search: EventIndex;
  /** Inbound webhook endpoints: managing them, and a call to one (the `/hooks/in/<token>` route). */
  readonly webhooks: WebhookEndpoints;
  /** Resolves at the next stored event (here or on another hub on the data), or after `ms`, or when `signal` aborts. */
  nextEvent(ms: number, signal?: AbortSignal): Promise<void>;
  /** Catalog a system's record events from its stored types now (its contract changed). */
  syncRecordEvents(system: SystemName): Promise<void>;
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
        // its listeners pause (or go on again), each told once
        void switched(change.event, change.to === 'true');
      }
    },
  });
  const service = new EventService({
    store: hub.store, bus: hub.bus, clock: hub.clock, log: hub.log, catalog, boot,
    keepsAudit: () => hub.capabilities.has('audit.systems'),
    check: (system, type, value) => hub.catalog.check(system, type, value),
    runCause: (run, store) => runCauseOf(store, run),
    counted: observeEvent(hub.telemetry),
  });
  const consumers = new EventConsumers({
    store: hub.store, clock: hub.clock, log: hub.log, ...(leases === undefined ? {} : { leases }),
    behind: (report) => emitHub('consumer.behind', { ...report }),
  });
  const systems = new SystemListeners({
    links: () => hub.link.connections, catalog: () => hub.catalog, events: () => catalog, consumers: () => consumers, grants: () => hub.link.grants, log: hub.log,
  });
  const hooks = new HookListeners({
    store: () => hub.store, links: () => hub.link.connections, events: () => catalog, consumers: () => consumers, log: hub.log,
    owner: async (fn) => { try { return (await hub.access.sharing({ kind: 'fn', fn })).owner; } catch { return undefined; } },
    scope: (actor) => hub.access.scope(actor),
    settings: async () => (await readEventsSettings(hub.store)).value,
    notify: (input) => hub.chat.notifications.notify(input),
  });
  const records = new RecordEvents({ service: () => service });
  const search = new EventIndex({
    store: hub.store, log: hub.log, catalog,
    indexer: () => hub.index.indexer, search: () => hub.index.search, embedders: () => hub.index.embedders,
    settings: async () => (await readEventsSettings(hub.store)).value,
  });
  /** Who waits for the next stored event (`hub/event_wait`). */
  const waiters = new Set<() => void>();
  const wake = (): void => { for (const waiter of [...waiters]) waiter(); };
  const nextEvent = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
    const done = (): void => { clearTimeout(timer); waiters.delete(done); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    waiters.add(done);
    signal?.addEventListener('abort', done, { once: true });
  });
  /** Index the catalog's types a moment after a contract changed (several changes, one pass). */
  let typesTimer: NodeJS.Timeout | undefined;
  const indexTypesSoon = (wait = 2_000): void => {
    clearTimeout(typesTimer);
    typesTimer = setTimeout(() => { void search.indexTypes().catch((error: unknown) => { hub.log.warn('events.index.types-failed', { error: error instanceof Error ? error.message : String(error) }); }); }, wait);
    typesTimer.unref();
  };
  const admin = new EventsAdmin({ store: hub.store, clock: hub.clock, catalog, scope: (actor) => hub.access.scope(actor), bus: hub.bus });
  const publicUrl = hub.settings.packagingEnv.FNLOOM_PUBLIC_URL;
  const webhooks = new WebhookEndpoints({
    store: hub.store, clock: hub.clock, scope: (actor) => hub.access.scope(actor), bus: hub.bus, service: () => service,
    hubUrl: publicUrl ?? hub.settings.hubEnv.FNLOOM_URL, publicUrl: publicUrl !== undefined,
  });
  const native = new NativeEventBridge({
    bus: hub.bus, service: () => service, store: hub.store, log: hub.log,
    capabilities: () => hub.capabilities.list(),
    systemInfo: async (system) => {
      const parsed = SystemName.safeParse(system);
      if (!parsed.success) return undefined;
      const connection = hub.link.connections.connections(parsed.data)[0];
      return { version: (await hub.catalog.manifest(parsed.data))?.version ?? '', protocol: connection?.protocol ?? 0 };
    },
    fnVisibility: async (fn) => (await hub.access.sharing({ kind: 'fn', fn: fn as QualifiedName })).visibility, // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a fn name the catalog just reported
  });
  /** An event type turned off or on: its consumers note it and hear it once. */
  const switched = async (name: QualifiedName, enabled: boolean): Promise<void> => {
    try {
      const family = (await catalog.get(name))?.record.decl.family;
      await consumers.switched(name, family, enabled);
    } catch (error) {
      hub.log.warn('events.switched.failed', { event: name, error: error instanceof Error ? error.message : String(error) });
    }
  };
  /** A system's record events, from its stored types now. */
  const syncRecordEvents = async (system: SystemName): Promise<void> => {
    const types = (await hub.catalog.typesOf(system)).flatMap((type) => (type.records === undefined ? [] : [{ ...type, records: type.records }]));
    await catalog.declare(system, types.flatMap(recordEventDecls), 'record');
  };
  const stops: Array<() => void> = [];
  const jobs = (): ScheduledJob[] => [{
    name: 'events.retention', every: RETENTION_EVERY, onHold: 'handoff',
    run: async (signal) => {
      await sweepEvents({
        store: hub.store, clock: hub.clock, log: hub.log,
        removed: (events) => search.removed(events),
        lost: (consumer, lost) => emitHub('consumer.behind', { consumer: consumer.id, kind: consumer.kind, lag: 0, age: 0, lost, why: 'retention removed events it had not read' }),
      }, signal);
    },
  }];
  return {
    services: { service, catalog, consumers, systems, records, admin, search, webhooks, nextEvent, syncRecordEvents, hooks, jobs },
    hooks: {
      work: {
        up: async () => {
          // the catalog after a new version (its native events), and the seq counter never behind the log
          await runDataSteps(hub.store, hub.log, [
            dataStep(HUB_DATA_STEPS.eventsCatalog, () => catalogStoredEvents(hub.store, catalog)),
            dataStep(HUB_DATA_STEPS.eventsSeqFloor, () => raiseSeqFloor(hub.store)),
          ], { version: HUB_INFO.version, clock: hub.clock });
          // every stored type's record events (a type added or changed while this version wasn't running)
          for (const system of [HUB_EVENTS_SYSTEM, ...(await allRows(hub.store.table('systems'))).map((row) => row.name)]) {
            await syncRecordEvents(system).catch((error: unknown) => { hub.log.warn('events.records.sync-failed', { system, error: error instanceof Error ? error.message : String(error) }); });
          }
          service.start();
          // every stored event goes in the index (words; vectors where declared), screened before every embedding
          stops.push(service.onStored((record) => { search.stored(record); }));
          const unscreen = hub.index.indexer.screenWith?.(search.screen);
          if (unscreen !== undefined) stops.push(unscreen);
          indexTypesSoon(0);
          native.start();
          // a stored event (here, or on another hub on the data) wakes the consumers that hear it at once
          stops.push(hub.bus.subscribe('event', (event) => { consumers.poke(pokedEvent(event)); wake(); }));
          if (context.remoteBus !== undefined) stops.push(context.remoteBus.subscribe('event', (event) => { consumers.poke(pokedEvent(event)); wake(); }));
          stops.push(hub.bus.subscribe('system.contract', ({ system }) => {
            indexTypesSoon();
            void syncRecordEvents(system).catch((error: unknown) => { hub.log.warn('events.records.sync-failed', { system, error: error instanceof Error ? error.message : String(error) }); });
            return systems.contractChanged(system);
          }));
          // a review approved (or declined): a system whose events grant went live (or away) is told what is on now
          stops.push(hub.bus.subscribe('capabilities.changed', () => systems.regranted().catch((error: unknown) => { hub.log.warn('events.on.regrant-failed', { error: error instanceof Error ? error.message : String(error) }); })));
          // the hooks: read now, and again whenever one of the hooks system's fns comes, goes or changes
          stops.push(hub.bus.subscribe('catalog.changed', ({ added, removed, updated }) => { hooks.catalogChanged([...added, ...removed, ...(updated ?? [])]); }));
          await hooks.refresh();
          consumers.start();
          await emitHub('hub.started', { version: HUB_INFO.version, boot, replicas: 1 });
        },
        pre: async () => {
          await emitHub('hub.stopping', { version: HUB_INFO.version, boot, why: 'stopping or handing over' }).catch(() => undefined);
          native.stop();
          await native.idle();
          for (const stop of stops.splice(0)) stop();
          clearTimeout(typesTimer);
          wake();
          await search.flush();
          await systems.stop();
          await hooks.stop();
          await consumers.stop();
          await service.stop();
          await leases?.releaseAll();
        },
      },
      links: {
        up: () => {
          stops.push(hub.link.connections.onChange((change) => { void systems.connected(change.system, change.connected); hooks.connected(change.system, change.connected); }));
          return Promise.resolve();
        },
      },
    },
    linkPlugins: [eventsLinkPlugin({ store: () => hub.store, service: () => hub.events.service, grants: () => hub.link.grants })],
  };
};
