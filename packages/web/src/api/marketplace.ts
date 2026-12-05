/** Callers for Browse systems (admins): the marketplace sources' listings, and installing one. */
import type { Hub } from './client.ts';

/** Make the marketplace callers. */
export function marketplaceApi(hub: Hub) {
  return {
    marketplaceSearch: hub.caller('marketplaceSearch'),
    marketplaceInstall: hub.caller('marketplaceInstall'),
  };
}

/** The marketplace callers. */
export type MarketplaceApi = ReturnType<typeof marketplaceApi>;
