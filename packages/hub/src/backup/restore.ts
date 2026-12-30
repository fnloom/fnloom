/**
 * Putting a whole-hub backup back (`fnloom restore <folder>`), on a stopped hub:
 *
 * 1. **Checks, before anything changes.** The folder is a backup this code reads (`backup.json`, its format), every
 *    file is there with the size and SHA-256 the manifest says, the database's data generation is one this version
 *    reads (the guard a hub runs when it starts: `HubMeta.assertReadable`), a sealed keys file opens with the
 *    passphrase, and no hub runs on the data folder (`hubInUse`).
 * 2. **Staging.** Each part is copied next to where it goes (`<path>.restoring-<time>`), on the same disk, so the swap
 *    is a rename.
 * 3. **The swap.** What is there now is moved aside as `<path>.replaced-<time>` (never deleted: the person removes it
 *    once the restored hub works), and the staged copy takes its place. A swap that fails part-way is undone.
 *
 * A backup made by an older version restores as it is: the hub upgrades it when it starts (copying the database
 * first, as for any update). One made by a newer version restores only when this version reads its data, with a note.
 */
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HUB_BACKUP_FORMAT, HUB_BACKUP_MANIFEST, HubBackupManifest, compareVersions } from '@fnloom/core';
import { z } from 'zod';
import { DataTooNewError, HUB_SCHEMA } from '../store/hub-meta.ts';
import { backupStamp, hashFile } from './make.ts';
import { withFileMeta } from './meta.ts';
import type { HubBackupPaths } from './paths.ts';
import { hubInUse, type HubInUse } from './running.ts';
import { SealedKeys, WrongPassphraseError, openKeys } from './seal.ts';

/** Why a backup can't be restored. */
export type BackupProblemCode = 'NOT_A_BACKUP' | 'FORMAT' | 'DAMAGED' | 'TOO_NEW' | 'HUB_RUNNING' | 'PASSPHRASE';

/** A restore refused before it changed anything (or undone). */
export class BackupProblem extends Error {
  override readonly name = 'BackupProblem';
  readonly code: BackupProblemCode;

  constructor(code: BackupProblemCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** The parts a backup's files may be in: a manifest naming anything else is refused. */
const PART_PATH = /^(database|keys|files|systems|stores|data)\/(?!.*(^|\/)\.\.?(\/|$))[^\\:]+$/;

/** Read a backup's manifest; `verify`: check every file's size and SHA-256 too. */
export async function readHubBackup(folder: string, options: { readonly verify?: boolean } = {}): Promise<HubBackupManifest> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(folder, HUB_BACKUP_MANIFEST), 'utf8'));
  } catch {
    throw new BackupProblem('NOT_A_BACKUP', `${folder} isn't a fnloom backup: it has no readable ${HUB_BACKUP_MANIFEST}.`);
  }
  const head = z.object({ kind: z.literal('fnloom-backup'), format: z.number().int() }).safeParse(raw);
  if (!head.success) throw new BackupProblem('NOT_A_BACKUP', `${folder} isn't a fnloom backup.`);
  if (head.data.format > HUB_BACKUP_FORMAT) throw new BackupProblem('FORMAT', `This backup was made by a newer fnloom (backup format ${String(head.data.format)}); this version reads format ${String(HUB_BACKUP_FORMAT)}. Restore it with that version or later.`);
  const parsed = HubBackupManifest.safeParse(raw);
  if (!parsed.success) throw new BackupProblem('NOT_A_BACKUP', `${folder}'s ${HUB_BACKUP_MANIFEST} doesn't read: ${parsed.error.issues[0]?.message ?? 'unknown problem'}.`);
  const manifest = parsed.data;
  const unsafe = manifest.files.filter((file) => !PART_PATH.test(file.path));
  if (unsafe.length > 0) throw new BackupProblem('DAMAGED', `The backup names files outside its parts: ${unsafe.map((f) => f.path).slice(0, 3).join(', ')}.`);
  if (options.verify !== false) {
    const problems: string[] = [];
    for (const file of manifest.files) {
      const full = join(folder, ...file.path.split('/'));
      const size = await stat(full).then((s) => s.size, () => undefined);
      if (size === undefined) { problems.push(`${file.path} is missing`); continue; }
      if (size !== file.bytes) { problems.push(`${file.path} is ${String(size)} bytes, not ${String(file.bytes)}`); continue; }
      if ((await hashFile(full)).sha256 !== file.sha256) problems.push(`${file.path} has changed since the backup was made`);
    }
    if (problems.length > 0) throw new BackupProblem('DAMAGED', `The backup is damaged: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? `; and ${String(problems.length - 5)} more` : ''}.`);
  }
  return manifest;
}

/** A backup checked for restoring here: its manifest, and what to tell the person before it goes ahead. */
export interface CheckedBackup {
  readonly manifest: HubBackupManifest;
  readonly notes: readonly string[];
}

/** Check a backup can be restored by this version: whole, and data this version reads. */
export async function checkHubBackup(folder: string, options: { readonly version: string }): Promise<CheckedBackup> {
  const manifest = await readHubBackup(folder);
  const notes: string[] = [];
  if (manifest.database === 'included') {
    try {
      await withFileMeta(join(folder, 'database', 'hub.sqlite'), options.version, (meta) => meta.assertReadable(HUB_SCHEMA));
    } catch (error) {
      if (error instanceof DataTooNewError) throw new BackupProblem('TOO_NEW', `This backup's data was updated by ${error.data.by} (data generation ${String(error.data.epoch)}), which fnloom ${options.version} can't read. Restore it with fnloom ${error.data.by} or later.`);
      throw new BackupProblem('DAMAGED', `The backup's database doesn't open: ${error instanceof Error ? error.message : String(error)}.`);
    }
  } else {
    notes.push('This backup has no database (it was backed up by its deployment): put that database back too.');
  }
  if (compareVersions(manifest.version, options.version) > 0) notes.push(`It was made by fnloom ${manifest.version}, newer than this ${options.version}; this version reads its data, but start ${manifest.version} or later if something is missing.`);
  if (manifest.keysFromEnvironment.length > 0) notes.push(`The hub it came from took ${manifest.keysFromEnvironment.join(', ')} from its environment: set the same values here, or its Vault and sign-ins won't open.`);
  if (manifest.keys === 'none') notes.push('It holds no keys file: the hub makes new keys, and secrets saved before (the Vault, provider keys) won\'t open.');
  return { manifest, notes };
}

/** What a restore is given. */
export interface RestoreOptions {
  readonly folder: string;
  /** The stopped hub's paths. */
  readonly paths: HubBackupPaths;
  /** This fnloom's version. */
  readonly version: string;
  /** Opens sealed keys. */
  readonly passphrase?: string | undefined;
  readonly clock: () => number;
  /** Whether a hub runs on the data folder (`hubInUse`); `force` skips a process that only seems alive. */
  readonly inUse?: (data: string) => Promise<HubInUse | undefined>;
  readonly force?: boolean;
  readonly progress?: (step: string) => void;
}

/** A finished restore. */
export interface Restored {
  readonly manifest: HubBackupManifest;
  /** What was there before, moved aside. */
  readonly replaced: readonly string[];
  readonly notes: readonly string[];
}

/** One place a restore puts something: where, and what (a file or folder in the backup, or bytes); absent: nothing. */
interface Target {
  readonly path: string;
  readonly from?: string | undefined;
  readonly bytes?: Buffer | undefined;
  /** The database: its journal files move with it. */
  readonly database?: boolean;
}

/** Restore a backup onto a stopped hub's data. */
export async function restoreHubBackup(options: RestoreOptions): Promise<Restored> {
  const { paths, folder } = options;
  const tell = options.progress ?? (() => undefined);
  tell('Checking the backup');
  const checked = await checkHubBackup(folder, { version: options.version });
  const { manifest } = checked;
  const notes = [...checked.notes];
  const running = await (options.inUse ?? hubInUse)(paths.data);
  if (running !== undefined && (running.how === 'answers' || options.force !== true)) {
    throw new BackupProblem('HUB_RUNNING', `A hub is running on ${paths.data} (process ${String(running.pid)}${running.version === undefined ? '' : `, fnloom ${running.version}`}). Stop it first${running.how === 'alive' ? ', or pass --force if that process is not a hub' : ''}.`);
  }
  // the keys, opened before anything changes
  let keys: Buffer | undefined;
  if (manifest.keys === 'sealed') {
    if (options.passphrase === undefined) throw new BackupProblem('PASSPHRASE', 'This backup\'s keys are sealed with a passphrase: give it (--passphrase - reads it from stdin, or set FNLOOM_BACKUP_PASSPHRASE).');
    try {
      keys = await openKeys(SealedKeys.parse(JSON.parse(await readFile(join(folder, 'keys', 'keys.sealed.json'), 'utf8'))), options.passphrase);
    } catch (error) {
      if (error instanceof WrongPassphraseError) throw new BackupProblem('PASSPHRASE', error.message);
      throw error;
    }
  } else if (manifest.keys === 'plain') {
    keys = await readFile(join(folder, 'keys', 'keys.json'));
  }

  const has = (part: string): boolean => manifest.parts.includes(part);
  const targets: Target[] = [];
  if (manifest.database === 'included') {
    if (paths.db === undefined) notes.push('This hub\'s database isn\'t a SQLite file (its deployment keeps it): the backup\'s database was not put back.');
    else targets.push({ path: paths.db, from: join(folder, 'database', 'hub.sqlite'), database: true });
  }
  targets.push({ path: paths.keys, bytes: keys });
  for (const part of ['files', 'systems', 'stores'] as const) targets.push({ path: paths[part], from: has(part) ? join(folder, part) : undefined });
  if (has('data')) {
    for (const name of await readdir(join(folder, 'data'))) targets.push({ path: join(paths.data, name), from: join(folder, 'data', name) });
  }

  const stamp = backupStamp(options.clock());
  const staged: Array<{ target: Target; stage: string | undefined }> = [];
  try {
    tell('Copying the backup in');
    await mkdir(paths.data, { recursive: true });
    for (const target of targets) {
      if (target.from === undefined && target.bytes === undefined) { staged.push({ target, stage: undefined }); continue; }
      const stage = `${target.path}.restoring-${stamp}`;
      await mkdir(dirname(stage), { recursive: true });
      if (target.bytes !== undefined) await writeFile(stage, target.bytes, { mode: 0o600 });
      else if (target.from !== undefined) await cp(target.from, stage, { recursive: true, errorOnExist: true, force: false });
      staged.push({ target, stage });
    }
  } catch (error) {
    for (const { stage } of staged) if (stage !== undefined) await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  tell('Putting it in place');
  const moved: Array<{ from: string; to: string }> = [];
  const replaced: string[] = [];
  const move = async (from: string, to: string): Promise<void> => { await rename(from, to); moved.push({ from, to }); };
  try {
    for (const { target, stage } of staged) {
      const aside = `${target.path}.replaced-${stamp}`;
      if (existsSync(target.path)) { await move(target.path, aside); replaced.push(aside); }
      if (target.database === true) {
        for (const suffix of ['-wal', '-shm', '-journal']) if (existsSync(`${target.path}${suffix}`)) await move(`${target.path}${suffix}`, `${aside}${suffix}`);
      }
      if (stage !== undefined) await move(stage, target.path);
    }
  } catch (error) {
    // undo, newest first: what was put in place goes back to staging, what was set aside comes back
    for (const { from, to } of moved.reverse()) await rename(to, from).catch(() => undefined);
    for (const { stage } of staged) if (stage !== undefined) await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return { manifest, replaced, notes };
}
