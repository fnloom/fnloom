/**
 * The hub events callers (`hubEventsSlice`), made from the one hub client: for everyone, the log, one event, search,
 * the types they may listen to, what the hook builder may offer, the live tail (their own) and their inbound webhook
 * endpoints (an admin's: everyone's); for admins, the catalog and its switches, counts, the durable consumers,
 * personal ticks and the hub's events settings. Pages reach them with `useEventsApi()`; a test provides its own under
 * `EVENTS_API`.
 */
import type { ActorId, EventLogItem } from '@fnloom/core';
import type { HubClient } from '@fnloom/sdk';
import { inject, type InjectionKey } from 'vue';
import { useStores } from '../../state/stores.ts';

/** Make the events callers. */
export function eventsApi(hub: HubClient) {
  return {
    eventLog: hub.caller('eventLog', { lastOnly: true }),
    /** One event; a page opening another supersedes it. */
    eventGet: hub.caller('eventGet', { lastOnly: true }),
    eventSearch: hub.caller('eventSearch', { lastOnly: true }),
    eventTypes: hub.caller('eventTypes', { dedupe: true }),
    hookRules: hub.caller('hookRules', { dedupe: true }),
    // inbound webhook endpoints: a person's own, or every one for an admin
    webhookRules: hub.caller('webhookRules', { dedupe: true }),
    webhookList: hub.caller('webhookList', { lastOnly: true }),
    webhookCreate: hub.caller('webhookCreate'),
    webhookUpdate: hub.caller('webhookUpdate'),
    webhookRotate: hub.caller('webhookRotate'),
    webhookDelete: hub.caller('webhookDelete'),
    /** Each event stored from now on that `user` may see (only the signed-in person's own tail is allowed). */
    tail: (user: ActorId, listener: (item: EventLogItem) => void): (() => void) => hub.on('eventTail', { user }, listener),
    // admins
    eventCatalog: hub.caller('eventCatalog', { lastOnly: true }),
    setEventSettings: hub.caller('setEventSettings'),
    setSystemEvents: hub.caller('setSystemEvents'),
    eventCounts: hub.caller('eventCounts', { dedupe: true }),
    eventConsumers: hub.caller('eventConsumers', { lastOnly: true }),
    setConsumerPersonal: hub.caller('setConsumerPersonal'),
    eventsSettings: hub.caller('eventsSettings', { dedupe: true }),
    setEventsSettings: hub.caller('setEventsSettings'),
    /** A system's fns (admins): the hooks system's saved hooks, for the listeners page. */
    systemFns: hub.caller('systemFns', { dedupe: true }),
  };
}

/** The events callers. */
export type EventsApi = ReturnType<typeof eventsApi>;

/** Where a test (or a page that has them) provides the callers. */
export const EVENTS_API: InjectionKey<EventsApi> = Symbol('events-api');

const made = new WeakMap<object, EventsApi>();

/** The events callers: those provided, else made once from the app's hub client. */
export function useEventsApi(): EventsApi {
  const given = inject(EVENTS_API, undefined);
  if (given !== undefined) { return given; }
  const hub = useStores().pages.hub;
  let api = made.get(hub);
  if (api === undefined) { api = eventsApi(hub); made.set(hub, api); }
  return api;
}
