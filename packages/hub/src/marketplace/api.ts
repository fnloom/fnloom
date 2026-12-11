/** Browse systems over the web API (admins; the owner on a personal hub): search the marketplace sources, read a listing's details, review a listing, and install it. */
import { plugin } from '@ayepi/plugin';
import { marketplaceSlice } from '@fnloom/core';
import type { FullHandlers } from '../api/web/access.ts';
import type { systemsPlugin } from '../api/web/systems.ts';
import type { MarketplaceInstaller } from './install.ts';

/** The marketplace plugin. Requires the systems plugin, which binds `adminOnly`. */
export function marketplacePlugin(installer: () => MarketplaceInstaller, systems: ReturnType<typeof systemsPlugin>) {
  return plugin({ name: 'web.marketplace', spec: marketplaceSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof marketplaceSlice> => ({
      marketplaceSearch: ({ data }) => installer().search(data.text, data.limit),
      marketplaceDetails: ({ data }) => installer().details(data),
      marketplaceReview: ({ data }) => installer().review(data),
      marketplaceInstall: ({ data, user }) => installer().install(data, user.id),
    }));
}
