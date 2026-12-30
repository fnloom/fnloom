/**
 * Where a hub's data is, as a backup and a restore see it: its database file, keys file, files, installed systems
 * and system stores (each may be set apart from the data folder: `FNLOOM_DB_FILE`, `FNLOOM_KEYS_FILE`, ...), and
 * the rest of the data folder. A running hub gives its own settings (`backupPathsOf`); the CLI, working on a stopped
 * hub's folder, reads the same settings from the environment and `.env` with the data folder it was given
 * (`backupPathsFor`).
 */
import { basename, resolve } from 'node:path';
import { authEnv, extensionsEnv, hubEnv, pushEnv, type HubSettings } from '../boot/env.ts';

/** A hub's data, for a backup or a restore. */
export interface HubBackupPaths {
  /** The data folder (`FNLOOM_DATA`). */
  readonly data: string;
  /** The SQLite database file; undefined when the database is another driver's (Postgres) or in memory. */
  readonly db: string | undefined;
  readonly keys: string;
  readonly files: string;
  readonly systems: string;
  readonly stores: string;
  /** Keys the hub takes from its environment instead of its keys file: they are the deployment's to keep. */
  readonly keysFromEnvironment: readonly string[];
}

/**
 * What a backup leaves out of the data folder, by name at its top: copies it can make again or doesn't need (update
 * downloads and runtimes, logs, the running hub's sockets, store drivers it installs again), and backups themselves.
 */
export const LEFT_OUT = ['backups', 'logs', 'run', 'runtimes', 'updates', 'store-drivers', 'stack.log'] as const;

/** Whether a name at the top of the data folder is one a backup leaves out, or what a restore set aside. */
export function leftOut(name: string, db: string | undefined): boolean {
  if ((LEFT_OUT as readonly string[]).includes(name)) return true;
  if (/\.(replaced|restoring)-[0-9TZ-]+$/.test(name) || name.endsWith('.partial')) return true;
  // the database and its journal files (copied on their own, consistently)
  if (db !== undefined && (name === basename(db) || name.startsWith(`${basename(db)}-`))) return true;
  return false;
}

/** The keys a hub takes from its environment (set and not empty). */
function fromEnvironment(settings: { readonly auth: Readonly<Record<string, unknown>>; readonly push: Readonly<Record<string, unknown>> }): string[] {
  const names = ['FNLOOM_JWT_SECRET', 'FNLOOM_SECRET_KEY', 'FNLOOM_FILES_SECRET'].filter((name) => typeof settings.auth[name] === 'string' && settings.auth[name] !== '');
  if (typeof settings.push['FNLOOM_VAPID_PUBLIC'] === 'string' && typeof settings.push['FNLOOM_VAPID_PRIVATE'] === 'string') names.push('FNLOOM_VAPID_PUBLIC', 'FNLOOM_VAPID_PRIVATE');
  return names;
}

/** A running hub's paths, from its settings. */
export function backupPathsOf(settings: Pick<HubSettings, 'hubEnv' | 'extensionsEnv' | 'authEnv' | 'pushEnv'>): HubBackupPaths {
  const h = settings.hubEnv;
  const db = h.FNLOOM_DB_FILE;
  const sqlite = settings.extensionsEnv.FNLOOM_STORE === 'sqlite' && db !== ':memory:' && db !== '';
  return {
    data: resolve(h.FNLOOM_DATA),
    db: sqlite ? resolve(db) : undefined,
    keys: resolve(h.FNLOOM_KEYS_FILE),
    files: resolve(h.FNLOOM_FILES_DIR),
    systems: resolve(h.FNLOOM_SYSTEMS_DIR),
    stores: resolve(h.FNLOOM_STORES_DIR),
    keysFromEnvironment: fromEnvironment({ auth: settings.authEnv, push: settings.pushEnv }),
  };
}

/**
 * A stopped hub's paths for a data folder: the hub's settings read from `source` (the environment over `.env`), with
 * `FNLOOM_DATA` set to the folder, so the paths derived from it follow it unless they are set on their own.
 */
export function backupPathsFor(data: string, source: Readonly<Record<string, unknown>>): HubBackupPaths {
  const given = { ...source, FNLOOM_DATA: data };
  hubEnv.set(given);
  extensionsEnv.set(given);
  authEnv.set(given);
  pushEnv.set(given);
  return backupPathsOf({ hubEnv: hubEnv.parse(), extensionsEnv: extensionsEnv.parse(), authEnv: authEnv.parse(), pushEnv: pushEnv.parse() });
}
