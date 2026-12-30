/**
 * Making a whole-hub backup: a folder `fnloom-backup-<time>` in the backups folder, written as
 * `fnloom-backup-<time>.partial` and renamed once complete, so a folder with the final name is always a whole backup.
 *
 * | part | from | in the backup |
 * |---|---|---|
 * | `database` | the hub's database (`FNLOOM_DB_FILE`), a consistent copy made while it runs | `database/hub.sqlite` |
 * | `keys` | `FNLOOM_KEYS_FILE`, which opens the Vault and signs sign-ins | `keys/keys.json`, or `keys/keys.sealed.json` with a passphrase |
 * | `files` | uploaded and stored files (`FNLOOM_FILES_DIR`) | `files/` |
 * | `systems` | installed systems (`FNLOOM_SYSTEMS_DIR`) | `systems/` |
 * | `stores` | stores of systems placed on the hub (`FNLOOM_STORES_DIR`), with their snapshots and kept copies | `stores/` |
 * | `data` | the rest of the data folder (certificates, extensions, workers, systems' own data), less `LEFT_OUT` | `data/` |
 *
 * Every SQLite file met on the way (a store, a system's own database) is copied the way the database is: `VACUUM INTO`
 * on a read-only connection in a thread of its own (`SqliteCopier`), so a store being written is copied whole and the
 * hub keeps answering. Other files are copied as they are; one that disappears meanwhile is skipped, and one that
 * can't be read is named in the manifest's `skipped`. The database is copied first: a file added after it is extra in
 * the backup, and the only loss is a file removed between the two.
 *
 * The manifest (`backup.json`) is written last: the version, the data generation of the copy (read from the copy's own
 * `_hub`), and each file's size and SHA-256, which `fnloom restore` checks before it changes anything.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HUB_BACKUP_FORMAT, HUB_BACKUP_MANIFEST, type HubBackupFile, type HubBackupManifest } from '@fnloom/core';
import { SqliteCopier } from '../store/copy-thread.ts';
import { fileFacts } from './meta.ts';
import { leftOut, type HubBackupPaths } from './paths.ts';
import { sealKeys } from './seal.ts';

/** How a backup is made. */
export interface MakeBackupOptions {
  readonly paths: HubBackupPaths;
  /** The folder the backup folder is made in. */
  readonly dir: string;
  /** The fnloom version making it. */
  readonly version: string;
  readonly hub?: string | undefined;
  readonly madeBy: 'hub' | 'folder';
  /**
   * Copies the database to a file (a running hub's store: `HubStore.backup`); false when it can't (the deployment backs
   * it up). Absent: the database file at `paths.db` is copied directly (a stopped hub).
   */
  readonly database?: ((file: string) => Promise<boolean>) | undefined;
  /** Seal the keys with this passphrase. */
  readonly passphrase?: string | undefined;
  readonly clock: () => number;
  /** Told the step and bytes copied as it goes. */
  readonly progress?: (step: string, done: number, total: number) => void;
}

/** A finished backup. */
export interface MadeBackup {
  readonly path: string;
  readonly name: string;
  readonly manifest: HubBackupManifest;
  readonly bytes: number;
}

/** A time as a name part, sortable, to the millisecond (`20261229T101500123Z`). */
export function backupStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:.]/g, '');
}

/** Whether a file is a SQLite database or one of its journal files, by name. */
const SQLITE = /\.(db|sqlite|sqlite3)$/i;
const JOURNAL = /\.(db|sqlite|sqlite3)-(wal|shm|journal)$/i;

/** A file to copy: where from, its path in the backup, and its size as measured first. */
interface Planned {
  readonly from: string;
  readonly to: string;
  readonly bytes: number;
}

/** Walk a folder: the files to copy under `prefix`, skipping links, journals and what `skip` says (relative paths). */
async function walk(root: string, prefix: string, skip: (rel: string, isDir: boolean) => boolean, out: Planned[], links: { n: number }): Promise<void> {
  if (!existsSync(root)) return;
  const visit = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join('/');
      if (entry.isSymbolicLink()) { links.n += 1; continue; }
      if (entry.isDirectory()) {
        if (!skip(rel, true)) await visit(full);
        continue;
      }
      if (!entry.isFile() || JOURNAL.test(entry.name) || skip(rel, false)) continue;
      const size = await stat(full).then((s) => s.size, () => undefined);
      if (size !== undefined) out.push({ from: full, to: `${prefix}/${rel}`, bytes: size });
    }
  };
  await visit(root);
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** Whether `child` is `parent` or inside it. */
function within(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel));
}

/** SHA-256 of a file, streamed. */
export async function hashFile(file: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    const piece = chunk instanceof Buffer ? chunk : Buffer.from(String(chunk));
    hash.update(piece);
    bytes += piece.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

/** Copy a file, hashing it on the way; `step` is told each piece's size. */
async function copyHashed(from: string, to: string, step: (bytes: number) => void): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  await pipeline(createReadStream(from), new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      bytes += chunk.length;
      step(chunk.length);
      done(null, chunk);
    },
  }), createWriteStream(to));
  return { sha256: hash.digest('hex'), bytes };
}

/** Make a whole-hub backup in `options.dir`. Nothing is left behind when it fails. */
export async function makeHubBackup(options: MakeBackupOptions): Promise<MadeBackup> {
  const { paths, clock } = options;
  const now = clock();
  await mkdir(options.dir, { recursive: true });
  let name: string;
  do {
    name = `fnloom-backup-${backupStamp(now)}-${randomBytes(3).toString('hex')}`;
  } while (existsSync(join(options.dir, name)) || existsSync(join(options.dir, `${name}.partial`)));
  const work = join(options.dir, `${name}.partial`);
  await mkdir(work, { recursive: true, mode: 0o700 });
  const copier = new SqliteCopier();
  try {
    const files: HubBackupFile[] = [];
    const skipped: string[] = [];
    const parts: string[] = [];
    const links = { n: 0 };
    // ─── what to copy, measured first (the total the progress counts against)
    const dest = resolve(options.dir);
    const own = [paths.files, paths.systems, paths.stores, paths.keys, ...(paths.db === undefined ? [] : [paths.db])];
    const plan: Record<'files' | 'systems' | 'stores' | 'data', Planned[]> = { files: [], systems: [], stores: [], data: [] };
    const outside = (full: string): boolean => within(full, dest);
    await walk(paths.files, 'files', (rel) => outside(join(paths.files, rel)), plan.files, links);
    await walk(paths.systems, 'systems', (rel) => outside(join(paths.systems, rel)), plan.systems, links);
    // a store's copy crossing the link for a move is left out (`<system>/moving`)
    await walk(paths.stores, 'stores', (rel, isDir) => (isDir && /^[^/]+\/moving$/.test(rel)) || outside(join(paths.stores, rel)), plan.stores, links);
    await walk(paths.data, 'data', (rel) => {
      const full = join(paths.data, rel);
      if (!rel.includes('/') && leftOut(rel, paths.db)) return true;
      return outside(full) || own.some((part) => part !== paths.data && within(full, part));
    }, plan.data, links);
    const dbBytes = paths.db === undefined ? 0 : (await stat(paths.db).then((s) => s.size, () => 0));
    const total = dbBytes + Object.values(plan).flat().reduce((sum, p) => sum + p.bytes, 0);
    let done = 0;
    const tell = (step: string): void => { options.progress?.(step, done, total); };
    const add = async (path: string, info?: { sha256: string; bytes: number }): Promise<void> => {
      files.push({ path, ...(info ?? await hashFile(join(work, path))) });
    };

    // ─── the database, first
    let database: HubBackupManifest['database'] = 'external';
    let schema: HubBackupManifest['schema'];
    let lastVersion: string | undefined;
    if (paths.db !== undefined || options.database !== undefined) {
      tell('Copying the database');
      const file = join(work, 'database', 'hub.sqlite');
      await mkdir(join(work, 'database'), { recursive: true });
      const made = options.database !== undefined ? await options.database(file) : paths.db !== undefined && existsSync(paths.db) ? (await copier.copy(paths.db, file), true) : false;
      if (made) {
        database = 'included';
        parts.push('database');
        await add('database/hub.sqlite');
        const facts = await fileFacts(file, options.version);
        if (facts.schema !== undefined) schema = { epoch: facts.schema.epoch, minReader: facts.schema.minReader, by: facts.schema.by };
        lastVersion = facts.lastVersion;
      } else {
        await rm(join(work, 'database'), { recursive: true, force: true });
      }
      done += dbBytes;
    }
    if (database === 'external') skipped.push('the database: it is backed up by its deployment (Postgres), not the hub');

    // ─── the keys
    let keys: HubBackupManifest['keys'] = 'none';
    const keyBytes = await readFile(paths.keys).catch((error: unknown) => { if (isMissing(error)) return undefined; throw error; });
    if (keyBytes !== undefined) {
      tell('Copying the keys');
      await mkdir(join(work, 'keys'), { recursive: true, mode: 0o700 });
      const path = options.passphrase === undefined ? 'keys/keys.json' : 'keys/keys.sealed.json';
      const body = options.passphrase === undefined ? keyBytes : Buffer.from(`${JSON.stringify(await sealKeys(keyBytes, options.passphrase), null, 2)}\n`);
      await writeFile(join(work, path), body, { mode: 0o600 });
      keys = options.passphrase === undefined ? 'plain' : 'sealed';
      parts.push('keys');
      await add(path);
    }

    // ─── files, systems, stores and the rest of the data folder
    const steps: Record<keyof typeof plan, string> = { files: 'Copying files', systems: 'Copying installed systems', stores: 'Copying system stores', data: 'Copying the rest of the data folder' };
    const unreadable: string[] = [];
    for (const part of ['files', 'systems', 'stores', 'data'] as const) {
      if (plan[part].length === 0) continue;
      tell(steps[part]);
      let last = 0;
      for (const item of plan[part]) {
        const to = join(work, ...item.to.split('/'));
        await mkdir(join(to, '..'), { recursive: true });
        try {
          if (SQLITE.test(item.from)) {
            // a consistent copy of a database (a store being written); a file that isn't one is copied as it is
            const copied = await copier.copy(item.from, to).then(() => true, () => false);
            if (copied) { done += item.bytes; await add(item.to); continue; }
          }
          const info = await copyHashed(item.from, to, (n) => { done += n; });
          await add(item.to, info);
        } catch (error) {
          await rm(to, { force: true });
          if (isMissing(error)) continue;
          unreadable.push(`${item.to} (${error instanceof Error ? error.message : String(error)})`);
        }
        // progress about once a megabyte at most, so a folder of small files doesn't flood whoever listens
        if (done - last > 1_048_576) { last = done; tell(steps[part]); }
      }
      if (files.some((f) => f.path.startsWith(`${part}/`))) parts.push(part);
    }
    if (unreadable.length > 0) skipped.push(`${String(unreadable.length)} file(s) that couldn't be read: ${unreadable.slice(0, 10).join(', ')}${unreadable.length > 10 ? ', …' : ''}`);
    if (links.n > 0) skipped.push(`${String(links.n)} link(s) (a system's install makes its own again)`);
    if (paths.keysFromEnvironment.length > 0) skipped.push(`keys set in the environment (${paths.keysFromEnvironment.join(', ')}): keep them with the backup yourself`);

    // ─── the manifest, last
    tell('Finishing');
    const manifest: HubBackupManifest = {
      kind: 'fnloom-backup', format: HUB_BACKUP_FORMAT, version: options.version, ...(options.hub === undefined ? {} : { hub: options.hub }),
      madeAt: now, madeBy: options.madeBy, database, ...(schema === undefined ? {} : { schema }), ...(lastVersion === undefined ? {} : { lastVersion }),
      keys, keysFromEnvironment: [...paths.keysFromEnvironment], parts, skipped, files,
    };
    await writeFile(join(work, HUB_BACKUP_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    const path = join(options.dir, name);
    await rename(work, path);
    await chmod(path, 0o700).catch(() => undefined);
    const bytes = files.reduce((sum, f) => sum + f.bytes, 0);
    options.progress?.('Done', total, total);
    return { path, name, manifest, bytes };
  } catch (error) {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    await copier.close();
  }
}

/** Whether a path is a folder (and not a link). */
export async function isFolder(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => undefined))?.isDirectory() === true;
}
