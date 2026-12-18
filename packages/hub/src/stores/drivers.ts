/**
 * The database drivers a store in Postgres or SQL Server needs, installed when an admin places a store there.
 *
 * The base package ships without them (`pg` for Postgres; `tedious` and `tarn` for SQL Server), so the default
 * install stays light: most stores live with the system or on the hub, on the SQLite the hub already carries. A
 * system shipped as a package zip gets them with its `server.external` when it is installed. A system that runs from
 * its source folder (fs, schedule) finds them in the hub's drivers folder instead: when its store is placed in an
 * external database (at install, or by a move), the hub `npm install`s the engine's drivers there, at the versions the
 * system's `system.json` lists, and the supervisor tells every system it starts where that folder is
 * (`FNLOOM_STORE_DRIVERS`), so the SDK loads them from it.
 *
 * Nothing is installed when the driver already resolves from the system's own folder or the drivers folder. A system
 * the hub didn't install (it runs elsewhere) brings its own; the hub can't install into its machine.
 *
 * A store with the system needs SQLite's drivers (better-sqlite3 and sqlite-vec, which carry native code), and every
 * system with a store lists them in its `server.external`. A zip gets them installed beside its bundle, and a system
 * that runs from a checkout or the package's `systems/` resolves them from the `node_modules` above it; a built system
 * run from a folder with nothing above it (one an extension package carries) has neither. For it, before the supervisor
 * starts it, the hub links its own copies into `<drivers>/sqlite/node_modules` (`ensureSqlite`, `STORE_SQLITE_LINKS`,
 * apart from the folder npm installs into, so an install never prunes them): the very ones the hub loads, so they are
 * built for the Node that runs the system (the hub's), and nothing is downloaded. A link left by an older hub
 * (its folder gone, or another version's) is pointed at this hub's copy again.
 */
import { createRequire } from 'node:module';
import { lstat, mkdir, realpath, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import { STORE_ENGINE_DRIVERS, STORE_DRIVER_RANGES, STORE_SQLITE_DRIVERS, STORE_SQLITE_LINKS, instanceLabel, type ExternalEngine, type InstanceRecord, type InstanceRef } from '@fnloom/core';
import { readManifest } from '../link/process.ts';

/** The refusal code when the hub couldn't install a driver an external store needs. */
export const STORE_DRIVER_MISSING = 'STORE_DRIVER_MISSING';

/** Installs npm packages into a folder: the hub's `NodeInstaller`. */
export interface DriverInstaller {
  installPackages(dir: string, specs: readonly string[]): Promise<void>;
}

/** What the drivers service is built from. */
export interface StoreDriversOptions {
  /** The shared drivers folder (`FNLOOM_STORE_DRIVERS_DIR`). */
  readonly dir: string;
  readonly installer: DriverInstaller;
  readonly log: Logger;
  /** Where the hub's own copy of a SQLite driver is (default `hubPackageDir`): a test's. */
  readonly hubPackage?: (name: SqliteDriver) => string | undefined;
}

/** The engine's name as an admin knows it. */
const ENGINE_NAME: Readonly<Record<ExternalEngine, string>> = { postgres: 'Postgres', sqlserver: 'SQL Server' };

/** SQLite's drivers, which a store with the system loads and every system with a store lists in `server.external`. */
export type SqliteDriver = (typeof STORE_SQLITE_DRIVERS)[number];

/** The folder of a package the hub itself loads (its own copy, built for the Node it runs on); undefined without one. */
export function hubPackageDir(name: string): string | undefined {
  let at: string;
  try {
    at = dirname(createRequire(import.meta.url).resolve(name));
  } catch {
    return undefined;
  }
  // up from its entry to its own package.json (sqlite-vec's exports leave its package.json out of resolve)
  while (!existsSync(join(at, 'package.json')) && dirname(at) !== at) { at = dirname(at); }
  return at;
}

/** Whether a package resolves from a folder, as Node would resolve it for code in that folder. */
function resolvesFrom(dir: string, name: string): boolean {
  try {
    createRequire(join(dir, 'package.json')).resolve(name);
    return true;
  } catch {
    return false;
  }
}

/** Installs the drivers of an external store's engine on demand. */
export class StoreDrivers {
  readonly #options: StoreDriversOptions;
  /** One install at a time: npm in one folder doesn't take two at once. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: StoreDriversOptions) {
    this.#options = options;
  }

  /** The shared drivers folder. */
  get dir(): string { return this.#options.dir; }

  /**
   * Make sure the instance's system can load the drivers for `engine`: nothing when they resolve from its folder or
   * the drivers folder, or when the hub didn't install it; otherwise they are installed into the drivers folder.
   * Refused (`STORE_DRIVER_MISSING`) with what to do when the install fails.
   */
  async ensure(record: Pick<InstanceRecord, 'system' | 'instance' | 'installed'> | undefined, ref: InstanceRef, engine: ExternalEngine): Promise<void> {
    const systemDir = record?.installed?.command.cwd;
    if (systemDir === undefined) { return; }
    const missing = STORE_ENGINE_DRIVERS[engine].filter((name) => !resolvesFrom(systemDir, name) && !resolvesFrom(this.#options.dir, name));
    if (missing.length === 0) { return; }
    const listed = await readManifest(systemDir).then((manifest) => manifest.server.external).catch((): Record<string, string> => ({}));
    const specs = missing.map((name) => `${name}@${listed[name] ?? STORE_DRIVER_RANGES[name]}`);
    const run = this.#queue.then(() => this.#install(ref, engine, specs));
    this.#queue = run.catch(() => undefined);
    await run;
  }

  /**
   * Make sure a system the hub runs from `systemDir` can load the SQLite drivers its `system.json` lists in
   * `server.external`: nothing when they resolve from its folder; otherwise the hub's own copies are linked into
   * `<drivers>/sqlite/node_modules` (a junction on Windows), where the SDK looks next (`FNLOOM_STORE_DRIVERS`). A
   * folder there that isn't a link (an admin's own install) is left alone. Returns the drivers it linked.
   */
  async ensureSqlite(systemDir: string): Promise<SqliteDriver[]> {
    const listed = await readManifest(systemDir).then((manifest) => Object.keys(manifest.server.external)).catch((): string[] => []);
    const needed = STORE_SQLITE_DRIVERS.filter((name) => listed.includes(name) && !resolvesFrom(systemDir, name));
    if (needed.length === 0) { return []; }
    const run = this.#queue.then(() => this.#linkSqlite(needed));
    this.#queue = run.catch(() => undefined);
    return await run;
  }

  async #linkSqlite(names: readonly SqliteDriver[]): Promise<SqliteDriver[]> {
    const { dir, log } = this.#options;
    const own = this.#options.hubPackage ?? hubPackageDir;
    const linked: SqliteDriver[] = [];
    for (const name of names) {
      const target = own(name);
      if (target === undefined) {
        log.warn('stores.drivers.sqlite-missing', { package: name, error: 'the hub has no copy of its own to link' });
        continue;
      }
      const link = join(dir, STORE_SQLITE_LINKS, 'node_modules', name);
      const [at, wanted] = await Promise.all([realpath(link).catch(() => undefined), realpath(target)]);
      if (at === wanted) { continue; }
      const found = await lstat(link).catch(() => undefined);
      if (found !== undefined && !found.isSymbolicLink()) { continue; }
      // only the link itself goes (unlink, else rmdir for a junction): never what it points at
      if (found !== undefined) { await unlink(link).catch(() => rmdir(link)); }
      await mkdir(dirname(link), { recursive: true });
      await symlink(wanted, link, process.platform === 'win32' ? 'junction' : 'dir');
      linked.push(name);
      log.info('stores.drivers.linked', { package: name, from: wanted, into: link });
    }
    return linked;
  }

  async #install(ref: InstanceRef, engine: ExternalEngine, specs: readonly string[]): Promise<void> {
    const { dir, installer, log } = this.#options;
    const label = instanceLabel(ref);
    log.info('stores.drivers.installing', { system: ref.system, instance: ref.instance, engine, packages: [...specs] });
    try {
      await mkdir(dir, { recursive: true });
      // a package.json of its own, so npm installs here and not into a folder above it
      if (!existsSync(join(dir, 'package.json'))) { await writeFile(join(dir, 'package.json'), `${JSON.stringify({ private: true, description: 'Database drivers for system stores in Postgres and SQL Server, installed by the hub.' }, null, 2)}\n`); }
      await installer.installPackages(dir, specs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('stores.drivers.install-failed', { system: ref.system, instance: ref.instance, engine, packages: [...specs], error: message });
      throw reject(502, STORE_DRIVER_MISSING, `The hub couldn't install the ${ENGINE_NAME[engine]} driver ${label}'s store needs (${specs.join(', ')}): ${message.split('\n')[0] ?? message}. `
        + `Check that this machine can reach the npm registry, or install it by hand (npm install --prefix "${dir}" ${specs.join(' ')}), then try again.`);
    }
    log.info('stores.drivers.installed', { system: ref.system, instance: ref.instance, engine, packages: [...specs] });
  }
}
