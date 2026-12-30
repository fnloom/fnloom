/**
 * Whole-hub backups on a running hub (Settings › Updates › Backups, `fnloom backup`): one at a time, made in the
 * background into the backups folder (`FNLOOM_BACKUP_DIR`, else `<data>/backups`) while the hub keeps working; the
 * view shows the step and bytes copied while it runs. Once one is made, older backups the hub made past
 * `FNLOOM_HUB_BACKUP_KEEP` are removed. `hub/backup.done` and `hub/backup.failed` are told as for an update's copy.
 *
 * Putting a backup back needs the hub stopped: `fnloom restore` (`restore.ts`).
 */
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import { HubBackupName, type HubBackupEntry, type HubBackupProgress, type HubBackupsView } from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import { makeHubBackup, type MadeBackup } from './make.ts';
import type { HubBackupPaths } from './paths.ts';
import { readHubBackup } from './restore.ts';

/** What the backups are made with. */
export interface HubBackupsOptions {
  readonly paths: HubBackupPaths;
  /** The backups folder. */
  readonly dir: string;
  readonly keep: number;
  readonly version: string;
  /** The hub's name now. */
  readonly hubName: () => string | undefined;
  /** The store's database copy (`HubStore.backup`); absent: the deployment backs the database up. */
  readonly database: ((file: string) => Promise<boolean>) | undefined;
  readonly clock: () => number;
  readonly log: Logger;
  readonly bus?: Pick<EventBus, 'publish'>;
}

/** The backups folder's whole-hub backups, newest first (folders whose manifest reads; their files aren't checked). */
export async function listHubBackups(dir: string): Promise<HubBackupEntry[]> {
  const names = await readdir(dir).catch(() => []);
  const found: HubBackupEntry[] = [];
  for (const name of names.filter((n) => HubBackupName.safeParse(n).success)) {
    const path = join(dir, name);
    const manifest = await readHubBackup(path, { verify: false }).catch(() => undefined);
    if (manifest === undefined) continue;
    found.push({ name, path, madeAt: manifest.madeAt, version: manifest.version, bytes: manifest.files.reduce((sum, f) => sum + f.bytes, 0), keys: manifest.keys, database: manifest.database });
  }
  return found.sort((a, b) => b.madeAt - a.madeAt || b.name.localeCompare(a.name));
}

/** Makes and lists a running hub's backups. */
export class HubBackups {
  readonly #o: HubBackupsOptions;
  #current: HubBackupProgress | undefined;
  #running: Promise<MadeBackup | undefined> | undefined;
  #failed: { at: number; error: string } | undefined;

  constructor(options: HubBackupsOptions) {
    this.#o = options;
  }

  async view(): Promise<HubBackupsView> {
    const backups = await listHubBackups(this.#o.dir);
    const newest = backups[0]?.madeAt ?? 0;
    return {
      folder: this.#o.dir, keep: this.#o.keep, backups,
      ...(this.#current === undefined ? {} : { current: this.#current }),
      ...(this.#failed !== undefined && this.#failed.at > newest ? { failed: this.#failed } : {}),
      databaseExternal: this.#o.database === undefined,
    };
  }

  /** Start a backup (refused while one is being made). Resolves once it has started; `settled` once it ends. */
  start(by: string, passphrase?: string): void {
    if (this.#running !== undefined) throw reject(409, 'BACKUP_RUNNING', 'A backup is being made already: wait for it to finish.');
    const startedAt = this.#o.clock();
    this.#current = { startedAt, by, step: 'Starting', done: 0, total: 0 };
    this.#running = this.#make(by, startedAt, passphrase).finally(() => { this.#current = undefined; this.#running = undefined; });
  }

  /** The backup being made, once it ends (undefined when none is, or it failed). */
  settled(): Promise<MadeBackup | undefined> {
    return this.#running ?? Promise.resolve(undefined);
  }

  async #make(by: string, startedAt: number, passphrase: string | undefined): Promise<MadeBackup | undefined> {
    const { log } = this.#o;
    log.info('backup.started', { by, dir: this.#o.dir, sealed: passphrase !== undefined });
    try {
      // what a backup cut short (the hub stopped mid-way) left behind
      for (const name of await readdir(this.#o.dir).catch(() => [])) {
        if (/^fnloom-backup-.*\.partial$/.test(name)) await rm(join(this.#o.dir, name), { recursive: true, force: true });
      }
      const made = await makeHubBackup({
        paths: this.#o.paths, dir: this.#o.dir, version: this.#o.version, hub: this.#o.hubName(), madeBy: 'hub', database: this.#o.database,
        passphrase, clock: this.#o.clock,
        progress: (step, done, total) => { this.#current = { startedAt, by, step, done, total }; },
      });
      log.info('backup.made', { path: made.path, bytes: made.bytes, ms: this.#o.clock() - startedAt, skipped: made.manifest.skipped.length });
      this.#o.bus?.publish('backup.done', { where: made.path, bytes: made.bytes });
      await this.#prune(made.name);
      return made;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#failed = { at: this.#o.clock(), error: message };
      log.warn('backup.failed', { dir: this.#o.dir }, error);
      this.#o.bus?.publish('backup.failed', { where: this.#o.dir, error: message });
      return undefined;
    }
  }

  /** Remove the hub's backups past the newest `keep` (never the one just made). */
  async #prune(made: string): Promise<void> {
    const all = await listHubBackups(this.#o.dir);
    for (const old of all.slice(this.#o.keep)) {
      if (old.name === made) continue;
      await rm(old.path, { recursive: true, force: true }).catch((error: unknown) => { this.#o.log.warn('backup.prune.failed', { path: old.path }, error); });
    }
  }
}
