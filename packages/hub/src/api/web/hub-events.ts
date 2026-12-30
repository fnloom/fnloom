/**
 * Hub events on the web API (`hubEventsSlice`, `events/admin.ts`): the log, one event, the types a person may listen to
 * and the live tail for everyone signed in, each keeping to what the person may see now; the catalog, its switches,
 * counts, consumers, the personal events a listening system may hear and the events settings for admins.
 *
 * The live tail (`eventTail`): `tailEvents` lets a person subscribe only to their own tail and tells the relay who the
 * socket listens as (so a sign-out ends it). Each event stored here or on another hub on the data (the relay's merged
 * bus) is read once and sent, without its payload, to each person tailing who may see it now.
 */
import { reject } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { EventTailParams, hubEventsSlice, tailEvents, type ActorId } from '@fnloom/core';
import type { WsConn } from '@ayepi/core';
import type { HubServices } from '../../boot/index.ts';
import type { HubEvents } from '../../bus.ts';
import type { FullHandlers } from './access.ts';
import { listenAs, subscription } from './index.ts';
import type { systemsPlugin } from './systems.ts';

/** The people tailing the log, by socket (a socket is forgotten when it closes). */
class Tailing {
  readonly #by = new Map<WsConn, ActorId>();

  add(conn: WsConn, user: ActorId): void {
    if (!this.#by.has(conn)) conn.req.signal.addEventListener('abort', () => { this.#by.delete(conn); }, { once: true });
    this.#by.set(conn, user);
  }

  people(): ActorId[] {
    return [...new Set(this.#by.values())];
  }
}

/** The hub events plugin. Requires the systems plugin, which binds `adminOnly` (and needs auth). */
export function hubEventsPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  const tailing = new Tailing();
  const admin = () => hub.events.admin;
  return plugin({ name: 'web.hub-events', spec: hubEventsSlice, requires: [systems] })
    .middleware(tailEvents, () => async (io) => {
      const { data, conn } = subscription(io);
      if (EventTailParams.parse(data).user !== io.ctx.user.id) throw reject(403, 'NOT_YOUR_EVENTS', 'you can only tail your own events');
      await listenAs(hub, conn, io.ctx);
      tailing.add(conn, io.ctx.user.id);
      return io.next();
    })
    .lifecycle((ctx) => {
      let stop: (() => void) | undefined;
      return {
        up: () => {
          const heard = ({ id }: HubEvents['event']): void => {
            const people = tailing.people();
            if (people.length === 0) return;
            void (async () => {
              const record = await hub.store.table('events').get(id);
              if (record === undefined) return;
              for (const { user, item } of await admin().tailFor(record, people)) ctx.emit('eventTail', { user }, item);
            })().catch((error: unknown) => { hub.log.warn('events.tail.failed', { error: error instanceof Error ? error.message : String(error) }); });
          };
          stop = hub.api.relay.onStored?.(heard) ?? hub.bus.subscribe('event', heard);
        },
        stop: () => { stop?.(); },
      };
    })
    .handlers((): FullHandlers<typeof hubEventsSlice> => ({
      eventLog: ({ data, user }) => admin().log(data, user),
      eventGet: ({ data, user }) => admin().get(data.id, data.details === true, user),
      eventTypes: ({ data, user }) => admin().types(data, user),
      eventSearch: async ({ data, user }) => ({ items: await hub.events.search.search(data, await admin().viewer(user.id)) }),
      hookRules: ({ user }) => admin().rules(user),
      webhookRules: ({ user }) => hub.events.webhooks.rules(user),
      webhookList: ({ user }) => hub.events.webhooks.list(user),
      webhookCreate: ({ data, user }) => hub.events.webhooks.create(data, user),
      webhookUpdate: ({ data, user }) => hub.events.webhooks.update(data, user),
      webhookRotate: ({ data, user }) => hub.events.webhooks.rotate(data.id, user),
      webhookDelete: ({ data, user }) => hub.events.webhooks.remove(data.id, user),
      eventCatalog: ({ data }) => admin().catalog(data),
      setEventSettings: ({ data, user }) => admin().setSettings(data.name, data.settings, user.id),
      setSystemEvents: async ({ data, user }) => ({ changed: await admin().setSystem(data, user.id) }),
      eventCounts: ({ data }) => admin().counts(data),
      eventConsumers: () => admin().consumers(),
      setConsumerPersonal: ({ data, user }) => admin().setPersonal(data.consumer, data.personal, user.id),
      eventsSettings: () => admin().settings(),
      setEventsSettings: ({ data, user }) => admin().setHubSettings(data.value, user.id),
    }));
}
