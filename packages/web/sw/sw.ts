/**
 * The web app's service worker. It shows each web push the hub sends (a notification's title and body, tagged by its
 * key, else its id, so a repeat replaces it; its second link, when it has one, as an action), and a click focuses an
 * open window of the app at that inbox item (following the second link for the action), or opens one. A chat notice
 * (`hub/notify_me`) is shown with its buttons, Reply, pictures and options, and a button press is posted to the hub
 * with the notice's own token, with no window opened (`state/notice-push.ts`).
 *
 * Page loads go to the network first, always: the app and its data are never served from a cache, so nothing is ever
 * stale. Only when the network fails does a page load get the offline page ("Can't reach your hub"), kept with the
 * mark at install (`OFFLINE_CACHE`), instead of the browser's error; it says "fnloom is updating" instead when a page
 * load shortly before was answered by the launcher's "updating" page (an update's short stop). Everything else (the API, sockets, files,
 * scripts) passes straight through.
 *
 * Its build is a few kilobytes and imports no shared chunk: what it imports (`push-payload.ts`, `notice-push.ts`,
 * `offline.ts`) imports nothing at run time but `@fnloom/core/push`. `npm run web:budget` checks it.
 */
import { ALSO_ACTION, clickedPath, pushTag, pushTargets, readPushPayload } from '../src/state/push-payload.ts';
import { APP_ICON, handleNoticeClick, noticeClick, noticeShown } from '../src/state/notice-push.ts';
import { OFFLINE_CACHE, OFFLINE_FILES, OFFLINE_PAGE, offlineFallback, type UpdatingSeen } from '../src/state/offline.ts';

declare const self: ServiceWorkerGlobalScope;

/** The last page load answered "fnloom is updating" (while the worker runs): a failed one soon after says "Updating". */
const updating: { value: UpdatingSeen | undefined; now: () => number } = { value: undefined, now: () => Date.now() };

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(OFFLINE_CACHE);
    await cache.addAll([...OFFLINE_FILES]);
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // an older offline cache goes; nothing else is ever cached
    for (const name of await caches.keys()) { if (name !== OFFLINE_CACHE) { await caches.delete(name); } }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  // a frame's document (a PDF, the sandbox page) is never the offline page
  if (event.request.mode !== 'navigate' || event.request.method !== 'GET' || event.request.destination !== 'document') { return; }
  event.respondWith(offlineFallback(() => fetch(event.request), async () => (await caches.match(OFFLINE_PAGE, { cacheName: OFFLINE_CACHE })) ?? Response.error(), updating));
});

self.addEventListener('push', (event) => {
  // a push that isn't JSON, or isn't one the hub sent, is dropped
  const payload = readPushPayload(() => event.data?.json());
  if (payload === undefined) { return; }
  // a chat notice: its buttons, Reply, pictures and options
  const notice = noticeShown(payload);
  if (notice !== undefined) { event.waitUntil(self.registration.showNotification(notice.title, notice.options)); return; }
  // `actions` and `renotify` are not in every DOM typing yet; browsers without them ignore them
  const options: NotificationOptions & { actions?: { action: string; title: string }[]; renotify?: boolean } = {
    body: payload.body, tag: pushTag(payload), icon: APP_ICON, data: pushTargets(payload),
    ...(payload.key === undefined ? {} : { renotify: true }),
    ...(payload.also === undefined ? {} : { actions: [{ action: ALSO_ACTION, title: payload.also.label }] }),
  };
  event.waitUntil(self.registration.showNotification(payload.title, options));
});

/** Focus an open window of the app at a path, or open one. */
async function openAt(path: string): Promise<void> {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const open = windows[0];
  if (open === undefined) { await self.clients.openWindow(path); return; }
  await open.navigate(path);
  await open.focus();
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // a chat notice's button is posted with its token; Reply and a tap open the reply page or its chat
  const notice = noticeClick(event.notification.data, event.action);
  if (notice !== undefined) {
    event.waitUntil(handleNoticeClick(notice, { fetch: (input, init) => fetch(input, init), open: openAt }));
    return;
  }
  const path = clickedPath(event.notification.data, event.action);
  event.waitUntil(openAt(path));
});
