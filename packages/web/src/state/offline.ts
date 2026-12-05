/**
 * The installed app's offline page: the service worker (`sw/sw.ts`) keeps it, and only it, in `OFFLINE_CACHE`, and
 * answers a page load with it when the network fails. The app and its data always come from the hub.
 */

/** The one cache the service worker keeps; a new name drops the old one when the worker activates. */
export const OFFLINE_CACHE = 'harness-offline-v1';
/** The offline page (`public/offline.html`, self-contained). */
export const OFFLINE_PAGE = '/offline.html';
/** Everything the cache holds. */
export const OFFLINE_FILES = [OFFLINE_PAGE] as const;

/** The header the launcher's answers carry while fnloom is updating (the version being installed). */
export const UPDATING_HEADER = 'x-fnloom-updating';

/** How long after a page load saw "updating" a failed one still says "Updating" (the hub is between versions). */
export const UPDATING_FOR = 5 * 60_000;

/** What the service worker remembers between page loads: the last time one was answered "updating", and the version. */
export interface UpdatingSeen {
  at: number;
  version: string;
}

/**
 * A page load: the network's answer whatever it is (an error page from the hub too, the launcher's "updating" page);
 * the offline page only when the network fails. When a page load lately was answered "updating" (`seen`, kept by the
 * caller), the offline page says fnloom is updating instead of that the hub can't be reached.
 */
export async function offlineFallback(network: () => Promise<Response>, offline: () => Promise<Response>, seen?: { value: UpdatingSeen | undefined; now: () => number }): Promise<Response> {
  try {
    const response = await network();
    const updating = response.headers.get(UPDATING_HEADER);
    if (seen !== undefined) seen.value = updating === null ? undefined : { at: seen.now(), version: updating };
    return response;
  } catch {
    const page = await offline();
    if (seen?.value === undefined || seen.now() - seen.value.at > UPDATING_FOR || !page.ok) return page;
    return new Response(updatingOffline(await page.text(), seen.value.version), { status: page.status, headers: page.headers });
  }
}

/** The offline page turned into "fnloom is updating" (`offline.html` shows that part when the root has `data-updating`). */
export function updatingOffline(html: string, version: string): string {
  const safe = version.replace(/[^0-9A-Za-z.+-]/g, '');
  return html.replace('<html lang="en">', `<html lang="en" data-updating="${safe === 'yes' ? '' : safe}">`);
}
