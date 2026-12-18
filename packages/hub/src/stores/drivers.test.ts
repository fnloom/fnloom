/**
 * The database drivers an external store needs, installed by the hub on demand: nothing when the system's folder
 * already resolves them (the repository, a zip's own `node_modules`) or the hub didn't install it; otherwise the
 * engine's packages go into the drivers folder at the versions the system's `system.json` names, one install at a
 * time; a failed install is refused saying what to do.
 */
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '@ayepi/core';
import { InstanceName, STORE_SQLITE_DRIVERS, STORE_SQLITE_LINKS, SystemName, type InstanceRecord, type InstanceRef } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { STORE_DRIVER_MISSING, StoreDrivers, hubPackageDir, type DriverInstaller, type SqliteDriver } from './drivers.ts';

const REF: InstanceRef = { system: SystemName.parse('schedule'), instance: InstanceName.parse('main') };
const SCHEDULE_DIR = join(import.meta.dirname, '..', '..', '..', '..', 'systems', 'schedule');

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'harness-drivers-')); });
afterEach(async () => {
  // the links a test made go first, as links: removing the folder must never reach what they point at
  for (const name of STORE_SQLITE_DRIVERS) { await unlink(join(dir, 'drivers', STORE_SQLITE_LINKS, 'node_modules', name)).catch(() => undefined); }
  await rm(dir, { recursive: true, force: true });
});

/** An instance row the hub installed from `cwd`. */
function installedAt(cwd: string): Pick<InstanceRecord, 'system' | 'instance' | 'installed'> {
  return {
    system: REF.system, instance: REF.instance,
    installed: {
      name: REF.system, instance: REF.instance, source: { path: cwd }, dir: cwd, command: { run: 'node', args: [], env: {}, cwd }, version: '0.1.0',
      autoStart: true, restart: { policy: 'on-failure', backoff: 1_000, maxPerHour: 5 }, status: 'stopped', installedBy: 'actor_test', installedAt: 0,
    },
  };
}

/** An installer that records what it was asked for, and fails when told to. */
function recording(fail?: string): DriverInstaller & { readonly asked: Array<{ dir: string; specs: readonly string[] }> } {
  const asked: Array<{ dir: string; specs: readonly string[] }> = [];
  return {
    asked,
    installPackages: (into, specs) => {
      asked.push({ dir: into, specs });
      return fail === undefined ? Promise.resolve() : Promise.reject(new Error(`${fail}\nnpm ERR! more detail`));
    },
  };
}

/** A system folder outside the repository (no node_modules above it to resolve from), with schedule's system.json. */
async function lonelySystem(): Promise<string> {
  const folder = join(dir, 'system');
  await mkdir(folder);
  await copyFile(join(SCHEDULE_DIR, 'system.json'), join(folder, 'system.json'));
  return folder;
}

describe('store drivers', () => {
  it('installs nothing when the system resolves the drivers itself, or when the hub did not install it', async () => {
    const installer = recording();
    const drivers = new StoreDrivers({ dir: join(dir, 'drivers'), installer, log: memoryLog().log });
    // in the repository, pg, tedious and tarn are the SDK's dev dependencies
    await drivers.ensure(installedAt(SCHEDULE_DIR), REF, 'postgres');
    await drivers.ensure(installedAt(SCHEDULE_DIR), REF, 'sqlserver');
    await drivers.ensure({ system: REF.system, instance: REF.instance }, REF, 'postgres');
    expect(installer.asked).toEqual([]);
  });

  it('installs the engine\'s drivers into the drivers folder, at the versions system.json names', async () => {
    const installer = recording();
    const folder = join(dir, 'drivers');
    const drivers = new StoreDrivers({ dir: folder, installer, log: memoryLog().log });
    const system = await lonelySystem();
    await drivers.ensure(installedAt(system), REF, 'sqlserver');
    expect(installer.asked).toEqual([{ dir: folder, specs: ['tedious@^20.0.0', 'tarn@^3.0.2'] }]);
    // a package.json of its own, so npm installs into this folder
    expect(JSON.parse(await readFile(join(folder, 'package.json'), 'utf8'))).toMatchObject({ private: true });
  });

  it('refuses with what to do when the install fails', async () => {
    const drivers = new StoreDrivers({ dir: join(dir, 'drivers'), installer: recording('npm ERR! network unreachable'), log: memoryLog().log });
    const system = await lonelySystem();
    const refused = await drivers.ensure(installedAt(system), REF, 'postgres').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused instanceof ApiError ? refused.code : '').toBe(STORE_DRIVER_MISSING);
    expect(refused instanceof Error ? refused.message : '').toMatch(/couldn't install the Postgres driver schedule@main's store needs \(pg@\^8\.23\.1\): npm ERR! network unreachable\. .*npm install --prefix/);
  });
});

/** Stand-ins for the hub's own copies of SQLite's drivers, in the test's folder (`version` tells two hubs' apart). */
async function hubCopies(version: string): Promise<(name: SqliteDriver) => string> {
  for (const name of STORE_SQLITE_DRIVERS) {
    const at = join(dir, `hub-${version}`, 'node_modules', name);
    await mkdir(at, { recursive: true });
    await writeFile(join(at, 'package.json'), JSON.stringify({ name, version, main: 'index.js' }));
    await writeFile(join(at, 'index.js'), `module.exports = { version: '${version}' };\n`);
  }
  return (name) => join(dir, `hub-${version}`, 'node_modules', name);
}

/** Where a system's SDK finds a SQLite driver in the drivers folder (`<drivers>/sqlite`), as a file. */
function foundIn(drivers: string, name: string): string {
  return createRequire(join(drivers, STORE_SQLITE_LINKS, 'package.json')).resolve(name);
}

describe("a store's SQLite drivers", () => {
  it("links the hub's own copies for a system whose folder has none, once", async () => {
    const folder = join(dir, 'drivers');
    const installer = recording();
    const drivers = new StoreDrivers({ dir: folder, installer, log: memoryLog().log, hubPackage: await hubCopies('1') });
    const system = await lonelySystem();
    expect(await drivers.ensureSqlite(system)).toEqual(['better-sqlite3', 'sqlite-vec']);
    for (const name of STORE_SQLITE_DRIVERS) {
      expect(foundIn(folder, name)).toBe(await realpath(join(dir, 'hub-1', 'node_modules', name, 'index.js')));
      expect((await lstat(join(folder, STORE_SQLITE_LINKS, 'node_modules', name))).isSymbolicLink()).toBe(true);
    }
    // linked already: nothing more, and nothing is installed with npm
    expect(await drivers.ensureSqlite(system)).toEqual([]);
    expect(installer.asked).toEqual([]);
  });

  it('links nothing when the system resolves them itself, or lists none', async () => {
    const folder = join(dir, 'drivers');
    const drivers = new StoreDrivers({ dir: folder, installer: recording(), log: memoryLog().log, hubPackage: await hubCopies('1') });
    // in the repository the system's own node_modules has them
    expect(await drivers.ensureSqlite(SCHEDULE_DIR)).toEqual([]);
    // a system without a store lists neither
    const plain = join(dir, 'plain');
    await mkdir(plain);
    await writeFile(join(plain, 'system.json'), JSON.stringify({ ...JSON.parse(await readFile(join(SCHEDULE_DIR, 'system.json'), 'utf8')), server: { entry: 'server/main.js', external: {} } }));
    expect(await drivers.ensureSqlite(plain)).toEqual([]);
    // nor a folder with no system.json
    expect(await drivers.ensureSqlite(join(dir, 'nothing'))).toEqual([]);
    expect(await readdir(dir)).not.toContain('drivers');
  });

  it("points a link an older hub left at this hub's copy, and leaves an admin's own install alone", async () => {
    const folder = join(dir, 'drivers');
    const system = await lonelySystem();
    await new StoreDrivers({ dir: folder, installer: recording(), log: memoryLog().log, hubPackage: await hubCopies('1') }).ensureSqlite(system);
    // the next version's hub, and an admin who put a real sqlite-vec in place of its link
    const vec = join(folder, STORE_SQLITE_LINKS, 'node_modules', 'sqlite-vec');
    await unlink(vec);
    await mkdir(vec);
    await writeFile(join(vec, 'package.json'), JSON.stringify({ name: 'sqlite-vec', version: 'own', main: 'own.js' }));
    await writeFile(join(vec, 'own.js'), 'module.exports = {};\n');
    const log = memoryLog();
    const next = new StoreDrivers({ dir: folder, installer: recording(), log: log.log, hubPackage: await hubCopies('2') });
    expect(await next.ensureSqlite(system)).toEqual(['better-sqlite3']);
    expect(foundIn(folder, 'better-sqlite3')).toBe(await realpath(join(dir, 'hub-2', 'node_modules', 'better-sqlite3', 'index.js')));
    expect(foundIn(folder, 'sqlite-vec')).toBe(join(await realpath(vec), 'own.js'));
    // the older hub's copy is still there: only the link was moved
    expect(await readFile(join(dir, 'hub-1', 'node_modules', 'better-sqlite3', 'index.js'), 'utf8')).toContain("'1'");
    // a link whose folder is gone (the older hub removed) is made again
    await rm(join(dir, 'hub-2'), { recursive: true });
    expect(await new StoreDrivers({ dir: folder, installer: recording(), log: memoryLog().log, hubPackage: await hubCopies('3') }).ensureSqlite(system)).toEqual(['better-sqlite3']);
    // (by the link itself: Node keeps what it resolved before for this process)
    expect(await realpath(join(folder, STORE_SQLITE_LINKS, 'node_modules', 'better-sqlite3'))).toBe(await realpath(join(dir, 'hub-3', 'node_modules', 'better-sqlite3')));
  });

  it("finds the hub's own copies, which a linked folder resolves to as the system would", async () => {
    const folder = join(dir, 'drivers');
    for (const name of STORE_SQLITE_DRIVERS) {
      const own = hubPackageDir(name);
      expect(own).toBeDefined();
      expect(JSON.parse(await readFile(join(own ?? '', 'package.json'), 'utf8'))).toMatchObject({ name });
    }
    const drivers = new StoreDrivers({ dir: folder, installer: recording(), log: memoryLog().log });
    expect(await drivers.ensureSqlite(await lonelySystem())).toEqual(['better-sqlite3', 'sqlite-vec']);
    const hub = createRequire(import.meta.url);
    for (const name of STORE_SQLITE_DRIVERS) { expect(foundIn(folder, name)).toBe(await realpath(hub.resolve(name))); }
  });
});
