/** Settings › Updates › Backups over the web API (admins; the owner on a personal hub). */
import { plugin } from '@ayepi/plugin';
import { backupsSlice } from '@fnloom/core';
import type { FullHandlers } from '../api/web/access.ts';
import type { systemsPlugin } from '../api/web/systems.ts';
import type { HubBackups } from './service.ts';

/** The backups plugin. Requires the systems plugin, which binds `adminOnly`. */
export function backupsPlugin(backups: () => HubBackups, systems: ReturnType<typeof systemsPlugin>) {
  return plugin({ name: 'web.backups', spec: backupsSlice, requires: [systems] })
    .handlers((): FullHandlers<typeof backupsSlice> => ({
      hubBackups: () => backups().view(),
      makeHubBackup: async ({ data, user }) => { backups().start(user.id, data.passphrase); return backups().view(); },
    }));
}
