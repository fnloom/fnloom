/**
 * Callers for Browse systems (admins): the marketplace sources' listings, a listing's details, its review, and installing it. A
 * paid system an extension package carries installs by name, as on the Systems page (`installSystem` with
 * `{ carried }`), and updates like any installed system (`upgradeSystem`).
 */
import type { Hub } from './client.ts';

/** Make the marketplace callers. */
export function marketplaceApi(hub: Hub) {
  return {
    marketplaceSearch: hub.caller('marketplaceSearch'),
    marketplaceDetails: hub.caller('marketplaceDetails'),
    marketplaceReview: hub.caller('marketplaceReview'),
    marketplaceInstall: hub.caller('marketplaceInstall'),
    installSystem: hub.caller('installSystem'),
    upgradeSystem: hub.caller('upgradeSystem'),
  };
}

/** The marketplace callers. */
export type MarketplaceApi = ReturnType<typeof marketplaceApi>;
