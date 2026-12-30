/**
 * Test helpers: a connection over a fake fetch, so a test answers the api system's requests from a table while seeing
 * which address each was pinned to.
 */
import type { PinnedConnect } from '@fnloom/sdk/server';

/** A connection that sends each request to `fetchFn` by its URL, recording the address it was pinned to (`addresses`). */
export function pinnedTo(fetchFn: typeof fetch): PinnedConnect & { readonly addresses: Array<[string, string | undefined]> } {
  const addresses: Array<[string, string | undefined]> = [];
  const connect: PinnedConnect = (url, address, init) => { addresses.push([url.href, address]); return fetchFn(url.href, init); };
  return Object.assign(connect, { addresses });
}
