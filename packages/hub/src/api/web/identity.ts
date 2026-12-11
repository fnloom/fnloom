/**
 * Build 8, the identity slice: the hub's display name, and its default time zone (admins; `boot/time-zone.ts`). Anyone may read it (the sign-in page shows it before anyone
 * signs in); admins set or clear it, and every open tab hears the change as the user event `identity`.
 */
import { plugin } from '@ayepi/plugin';
import { identitySlice } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import type { FullHandlers } from './access.ts';
import { applyHubTimeZone, setHubTimeZone } from '../../boot/time-zone.ts';
import type { systemsPlugin } from './systems.ts';

/** The identity plugin. Requires the systems plugin, which binds `adminOnly`. */
export function identityPlugin(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  return plugin({ name: 'web.identity', spec: identitySlice, requires: [systems] })
    .handlers((): FullHandlers<typeof identitySlice> => ({
      identity: () => hub.api.identity.identity(),
      setHubName: ({ data, user }) => hub.api.identity.setName(data.name, user.id),
      hubTimeZone: () => applyHubTimeZone(hub.store, hub.settings.hubEnv.FNLOOM_TIME_ZONE),
      setHubTimeZone: ({ data, user }) => setHubTimeZone(hub.store, hub.settings.hubEnv.FNLOOM_TIME_ZONE, data.timeZone, user.id, hub.clock()),
    }));
}
