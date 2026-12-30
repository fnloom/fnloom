/**
 * Whole-hub backups (`fnloom backup` / `fnloom restore`, and Settings › Updates › Backups): the shapes the hub, the
 * CLI and the web app share.
 *
 * A backup is a folder, `fnloom-backup-<time>`, holding everything a hub needs to start again somewhere else: its
 * database (a consistent copy made while it runs), its keys (`keys.json`, which open the Vault; sealed with a
 * passphrase when one is given), uploaded files, installed systems, the stores of systems placed on the hub, and the
 * rest of the data folder (certificates, extensions, workers). Its `backup.json` (`HubBackupManifest`) says which
 * version made it, the data generation it holds, and each file's size and checksum, so a restore checks the copy and
 * whether this version can read it before it touches anything.
 */
import { z } from 'zod';
import { Timestamp } from './primitives.ts';

/** The manifest format this code writes and reads. */
export const HUB_BACKUP_FORMAT = 1;

/** The file in a backup folder that describes it. */
export const HUB_BACKUP_MANIFEST = 'backup.json';

/** A backup folder's name: `fnloom-backup-<time>` (`20261229T101500123Z`, sortable), with a few random letters. */
export const HubBackupName = z.string().regex(/^fnloom-backup-\d{8}T\d{9}Z-[0-9a-f]{6}$/, 'a backup folder name');
export type HubBackupName = z.infer<typeof HubBackupName>;

/** One file in a backup: its path inside the folder (forward slashes), its size and its SHA-256 (hex). */
export const HubBackupFile = z.object({ path: z.string().min(1), bytes: z.number().int().min(0), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
export type HubBackupFile = z.infer<typeof HubBackupFile>;

/**
 * How the hub's keys are in a backup: `plain` (`keys/keys.json` as the hub wrote it), `sealed` (with a passphrase:
 * `keys/keys.sealed.json`), or `none` (the hub had no keys file).
 */
export const HubBackupKeys = z.enum(['plain', 'sealed', 'none']);
export type HubBackupKeys = z.infer<typeof HubBackupKeys>;

/** The data generation a backup's database holds (the `_hub` bookkeeping): a restore refuses one this version can't read. */
export const HubBackupSchema = z.object({ epoch: z.number().int().min(0), minReader: z.number().int().min(0), by: z.string() });
export type HubBackupSchema = z.infer<typeof HubBackupSchema>;

/** `backup.json`: what a backup holds and which version made it. */
export const HubBackupManifest = z.object({
  kind: z.literal('fnloom-backup'),
  format: z.number().int().min(1),
  /** The fnloom version that made it. */
  version: z.string(),
  /** The hub's name when it was made. */
  hub: z.string().optional(),
  madeAt: Timestamp,
  /** Made by a running hub (`hub`) or from a stopped hub's data folder (`folder`). */
  madeBy: z.enum(['hub', 'folder']),
  /** `included`: `database/hub.sqlite`; `external`: a database the deployment backs up itself (Postgres). */
  database: z.enum(['included', 'external']),
  /** The data generation of the database copy (absent: from before versions were recorded, or external). */
  schema: HubBackupSchema.optional(),
  /** The last version that ran on the data. */
  lastVersion: z.string().optional(),
  keys: HubBackupKeys,
  /** Keys the hub takes from its environment instead of `keys.json` (`FNLOOM_SECRET_KEY`, …): not in the backup. */
  keysFromEnvironment: z.array(z.string()).default([]),
  /** The parts it holds: `database`, `keys`, `files`, `systems`, `stores`, `data`. */
  parts: z.array(z.string()),
  /** What it left out on purpose, in words. */
  skipped: z.array(z.string()).default([]),
  files: z.array(HubBackupFile),
});
export type HubBackupManifest = z.infer<typeof HubBackupManifest>;

/** A backup as Settings › Updates lists it. */
export const HubBackupEntry = z.object({
  name: z.string(),
  /** Its folder on the hub's machine. */
  path: z.string(),
  madeAt: Timestamp,
  version: z.string(),
  bytes: z.number().int().min(0),
  keys: HubBackupKeys,
  database: z.enum(['included', 'external']),
});
export type HubBackupEntry = z.infer<typeof HubBackupEntry>;

/** A backup being made: its step and how far it has got. */
export const HubBackupProgress = z.object({
  startedAt: Timestamp,
  by: z.string(),
  step: z.string(),
  /** Bytes copied so far, and in all (the total as first measured; files added meanwhile can push past it). */
  done: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type HubBackupProgress = z.infer<typeof HubBackupProgress>;

/** Settings › Updates › Backups. */
export const HubBackupsView = z.object({
  /** Where this hub writes its backups (`FNLOOM_BACKUP_DIR`, else `<data>/backups`). */
  folder: z.string(),
  /** How many of its backups the hub keeps (`FNLOOM_HUB_BACKUP_KEEP`); older ones are removed. */
  keep: z.number().int().min(1),
  /** Newest first. */
  backups: z.array(HubBackupEntry),
  current: HubBackupProgress.optional(),
  /** The last backup that failed, when it is newer than the last that worked. */
  failed: z.object({ at: Timestamp, error: z.string() }).optional(),
  /** The database is one the deployment backs up (Postgres): backups hold everything else. */
  databaseExternal: z.boolean(),
});
export type HubBackupsView = z.infer<typeof HubBackupsView>;

/** Make a backup now. `passphrase`: seal the keys with it (it is needed again to restore). */
export const MakeHubBackup = z.object({ passphrase: z.string().min(8, 'at least 8 characters').max(1024).optional() });
export type MakeHubBackup = z.infer<typeof MakeHubBackup>;
