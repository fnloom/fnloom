/**
 * Whole-hub backups from the command line:
 *
 * - `fnloom backup [--to <dir>] [--passphrase -]`: ask the running hub to make a backup (a consistent copy while it
 *   keeps working) into its backups folder, follow it until it is made, and print where it is. `--to` copies it into a
 *   folder of your own too, when the hub is on this machine. `--passphrase -` seals the hub's keys with a passphrase
 *   read from stdin (or `FNLOOM_BACKUP_PASSPHRASE`): restoring then needs it.
 * - `fnloom backup --data <dir> [--to <dir>]`: back up a stopped hub's data folder directly, no hub needed.
 * - `fnloom restore <backup folder> [--data <dir>] [--passphrase -] [--force]`: put a backup back onto a stopped hub's
 *   data folder (default `~/.fnloom`): the backup is checked first (every file, and that this version reads its data),
 *   then what is there now is moved aside as `<path>.replaced-<time>`, never deleted. Start the hub afterwards.
 */
import { cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadEnv } from '@ayepi/env/load';
import type { HubBackupsView } from '@fnloom/core';
import { BackupProblem, HUB_INFO, backupPathsFor, hubInUse, makeHubBackup, restoreHubBackup } from '@fnloom/hub/backup';
import { z } from 'zod';
import { HUB_OPTIONS, command, type CliIo, type CliOutput } from '../command.ts';
import { secretOption, type SecretFlag } from '../hub.ts';
import { dataFolder } from '../local.ts';

/** How `--passphrase` is read. */
export const PASSPHRASE: SecretFlag = { flag: '--passphrase', env: 'FNLOOM_BACKUP_PASSPHRASE', stdin: true };

/** Bytes in a few characters: `512 B`, `3.4 MB`. */
export function sizeWords(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(1)} ${units[unit] ?? 'TB'}`;
}

/** The passphrase: `--passphrase` (`-` reads stdin), else `FNLOOM_BACKUP_PASSPHRASE`; at least 8 characters. */
async function passphraseOf(given: string | undefined, io: CliIo): Promise<string | undefined> {
  const fromEnv = io.env['FNLOOM_BACKUP_PASSPHRASE']?.trim() ?? '';
  const value = await secretOption(given, io, PASSPHRASE) ?? (fromEnv === '' ? undefined : fromEnv);
  if (value !== undefined && value.length < 8) throw new Error('the passphrase needs at least 8 characters');
  return value;
}

/** The hub's settings as a stopped hub would read them here: the environment over `.env` in the folder. */
function hubSource(io: CliIo): Record<string, unknown> {
  return { ...loadEnv({ files: [join(io.cwd, '.env')] }), ...io.env };
}

/** Print a step when it changes, with how far it has got. */
function stepPrinter(out: CliOutput): (step: string, done: number, total: number) => void {
  let last = '';
  return (step, done, total) => {
    if (step === last) return;
    last = step;
    out.line(total > 0 && step !== 'Done' ? `${step} (${sizeWords(done)} of ${sizeWords(total)})` : step);
  };
}

export const backupCommand = command({
  path: ['backup'],
  summary: 'Back up the whole hub (database, keys, files, systems and their stores) while it runs, or a stopped hub’s folder with --data.',
  usage: '[--to <dir>] [--passphrase -] [--data <dir>]',
  args: z.object({
    positionals: z.tuple([]),
    values: z.object({ ...HUB_OPTIONS, to: z.string().min(1).optional(), passphrase: z.string().optional(), data: z.string().min(1).optional() }),
  }),
  async run({ values }, io) {
    const passphrase = await passphraseOf(values.passphrase, io);
    const to = values.to === undefined ? undefined : resolve(io.cwd, values.to);
    if (values.data !== undefined) {
      // a stopped hub's folder, backed up here
      const data = dataFolder(io.cwd, values.data, io.env);
      const running = await hubInUse(data);
      if (running?.how === 'answers') { io.out.warn(`a hub is running on ${data}: run fnloom backup without --data, and it makes the backup while it runs`); return 1; }
      const made = await makeHubBackup({ paths: backupPathsFor(data, hubSource(io)), dir: to ?? join(data, 'backups'), version: HUB_INFO.version, madeBy: 'folder', passphrase, clock: Date.now, progress: stepPrinter(io.out) });
      io.out.line(`backed up to ${made.path} (${sizeWords(made.bytes)})`);
      for (const note of made.manifest.skipped) io.out.warn(`left out: ${note}`);
      if (made.manifest.keys === 'plain') io.out.warn('the backup holds the hub\'s keys unsealed: anyone with it can open its Vault. Keep it private, or back up with --passphrase -.');
      return 0;
    }
    const hub = await io.hub(values);
    try {
      let view: HubBackupsView = await hub.api.call('makeHubBackup', passphrase === undefined ? {} : { passphrase });
      const startedAt = view.current?.startedAt ?? Date.now();
      const print = stepPrinter(io.out);
      while (view.current !== undefined) {
        print(view.current.step, view.current.done, view.current.total);
        await io.sleep(1_000);
        view = await hub.api.call('hubBackups', {});
      }
      const made = view.backups.find((backup) => backup.madeAt >= startedAt);
      if (made === undefined) { io.out.warn(`the backup failed: ${view.failed?.error ?? 'no backup was made'}`); return 1; }
      io.out.line(`backed up to ${made.path} (${sizeWords(made.bytes)}) on the hub's machine`);
      if (view.databaseExternal) io.out.warn('left out: the database, which its deployment backs up (Postgres)');
      if (made.keys === 'plain') io.out.warn('the backup holds the hub\'s keys unsealed: anyone with it can open its Vault. Keep it private, or back up with --passphrase -.');
      if (to !== undefined) {
        if (!existsSync(made.path)) { io.out.warn(`the hub is on another machine: copy ${made.path} from there`); return 1; }
        await cp(made.path, join(to, made.name), { recursive: true, errorOnExist: true, force: false });
        io.out.line(`copied to ${join(to, made.name)}`);
      }
      return 0;
    } finally {
      hub.close();
    }
  },
});

export const restoreCommand = command({
  path: ['restore'],
  summary: 'Put a backup back onto a stopped hub (what is there now is moved aside, not deleted).',
  usage: '<backup folder> [--data <dir>] [--passphrase -] [--force]',
  args: z.object({
    positionals: z.tuple([z.string().min(1)]),
    values: z.object({ data: z.string().min(1).optional(), passphrase: z.string().optional(), force: z.boolean().default(false) }),
  }),
  async run({ positionals, values }, io) {
    const folder = resolve(io.cwd, positionals[0]);
    const data = dataFolder(io.cwd, values.data, io.env);
    const passphrase = await passphraseOf(values.passphrase, io);
    try {
      const restored = await restoreHubBackup({
        folder, paths: backupPathsFor(data, hubSource(io)), version: HUB_INFO.version, passphrase, clock: Date.now, force: values.force,
        progress: (step) => { io.out.line(step); },
      });
      const { manifest } = restored;
      io.out.line(`restored the backup from ${new Date(manifest.madeAt).toISOString()} (fnloom ${manifest.version}${manifest.hub === undefined ? '' : `, ${manifest.hub}`}) onto ${data}`);
      for (const note of restored.notes) io.out.warn(note);
      if (restored.replaced.length > 0) io.out.line(`what was there before is kept beside it: ${restored.replaced.join(', ')} (remove it once the hub works)`);
      io.out.line('start the hub to use it (fnloom start)');
      return 0;
    } catch (error) {
      if (error instanceof BackupProblem) { io.out.warn(error.message); return 1; }
      throw error;
    }
  },
});
