/**
 * The inbox slice: a person's notifications, marking them read, and subscribing a browser to web push. A browser that
 * subscribes again (same endpoint) updates its subscription instead of adding another. Chat notices (`hub/notify_me`):
 * their settings, the reply page's view of one, and answering one, from the app or (with its token) the service worker.
 */
import { plugin } from '@ayepi/plugin';
import { inboxSlice, compact, mintId } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { type FullHandlers } from './access.ts';
import type { authPlugin } from './auth.ts';
import type { systemsPlugin } from './systems.ts';
import type { HubReads } from '../reads.ts';
import { readingFor } from '../../store/acting.ts';
import { notifyMeOf } from '../../boot/notify-me-fn.ts';

/** The inbox plugin. */
export function inboxPlugin(hub: HubServices, auth: ReturnType<typeof authPlugin>, reads: HubReads, systems: ReturnType<typeof systemsPlugin>) {
  const { chat, api, store } = hub;
  return plugin({ name: 'web.inbox', spec: inboxSlice, requires: [auth, systems] })
    .handlers((): FullHandlers<typeof inboxSlice> => ({
      // read as the person (`store/acting.ts`): a plain read of their notifications
      notifications: (io) => (io.data.query === undefined ? readingFor(io.user, () => chat.notifications.list(io.user.id, compact(io.data))) : reads.lists.page('notifications', io.data.query, io.user)),
      readNotifications: async ({ data, user }) => {
        await chat.notifications.read(user.id, data.ids);
      },
      pushKey: () => ({ publicKey: api.push.publicKey() }),
      subscribePush: async ({ data, user }) => {
        const table = store.table('pushSubscriptions');
        const existing = (await table.find({ where: { user: user.id, endpoint: data.endpoint }, limit: 1 })).items[0];
        if (existing !== undefined) {
          await table.update(existing.id, { keys: data.keys, device: data.device });
          return { id: existing.id };
        }
        const id = mintId('push');
        await table.insert({ id, user: user.id, endpoint: data.endpoint, keys: data.keys, device: data.device, createdAt: hub.clock() });
        hub.log.info('push.subscribed', { user: user.id, push: id });
        return { id };
      },
      // chat notices (`hub/notify_me`): the service worker answers with the notice's token, the app with the sign-in
      respondNotification: ({ data }) => notifyMeOf(hub).respond(data),
      noticeReply: ({ data, user }) => notifyMeOf(hub).view(data.notification, user.id),
      answerNotification: ({ data, user }) => notifyMeOf(hub).answer(data, user.id),
      myNotifyMe: ({ user }) => notifyMeOf(hub).personView(user.id),
      setMyNotifyMe: ({ data, user }) => notifyMeOf(hub).setPerson(user.id, data.value),
      notifyMeSettings: () => notifyMeOf(hub).settings(),
      setNotifyMeSettings: ({ data, user }) => notifyMeOf(hub).setSettings(data.value, user.id),
    }));
}
