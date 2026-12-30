/** Callers for Settings › Updates › Backups (admins). */
import type { Hub } from './client.ts';

/** Make the backup callers. */
export function backupsApi(hub: Hub) {
  return {
    hubBackups: hub.caller('hubBackups'),
    makeHubBackup: hub.caller('makeHubBackup'),
  };
}

/** The backup callers. */
export type BackupsApi = ReturnType<typeof backupsApi>;
