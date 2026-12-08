/**
 * How the supervisor gets installed instances (their processes are started by the SDK's shared `ProcessStarter`):
 * `Installer` fetches a system from a folder, an npm package, a git repository or an uploaded package zip, and reads what it is from its `system.json`
 * (`SystemPackageManifest`, the one source of a system's name, version and entries).
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { LINK_PROTOCOLS, PACKAGE_MANIFEST_FILE, type InstallSource, type InstalledSystem, type ProtocolRange, type SystemPackageManifest } from '@fnloom/core';
import { PackageError, checkManifest } from './package/format.ts';
import { readPackage, writeTree } from './package/index.ts';
import { INLINE_ZIPS, type ZipWork } from './packages.ts';

/** How to run a system's process. */
export type SystemCommand = InstalledSystem['command'];

/** What an installed folder holds: its manifest, its server entry file (absolute) and the folder. */
export interface SystemPackage {
  readonly manifest: SystemPackageManifest;
  /** The server entry, absolute. */
  readonly entry: string;
  /** The folder the package is in. */
  readonly dir: string;
}

/** Fetches systems and reads what they are. */
export interface Installer {
  /** Put the system a source names into `dir` (for a folder source, nothing is copied) and describe it. */
  fetch(source: InstallSource, dir: string): Promise<SystemPackage>;
  /** Describe the system in a folder (its `system.json`). */
  describe(dir: string): Promise<SystemPackage>;
}

/** Where package zips come from: the hub's content store, by hash. */
export interface ZipSource {
  /** The bytes stored under a hash; refused when there are none. */
  bytes(hash: string): Promise<Uint8Array>;
}

const run = promisify(execFile);

/**
 * The home folder a fetched system's npm installs and its process share, inside the system's own folder (its version
 * folder, or the drivers folder): a dependency that keeps files under the home at install, such as puppeteer's Chrome
 * in `~/.cache/puppeteer`, finds them there when the system runs. The hub's own home may be read-only (a container)
 * or another account's. On Windows Node reads the home from USERPROFILE, not HOME, so there both stay the account's.
 */
export function packageHome(dir: string): string {
  return join(dir, '.home');
}

/** Read and check a folder's `system.json`: it parses and speaks this hub's link protocol. */
export async function readManifest(dir: string, protocol: number | ProtocolRange = LINK_PROTOCOLS): Promise<SystemPackageManifest> {
  const { manifest, problems } = checkManifest(new Uint8Array(await readFile(join(dir, PACKAGE_MANIFEST_FILE))), protocol);
  if (manifest === undefined || problems.length > 0) { throw new PackageError(problems); }
  return manifest;
}

/** Fetches systems with npm and git, unpacks package zips, and reads their `system.json`. */
export class NodeInstaller implements Installer {
  readonly #npm: string;
  readonly #git: string;
  readonly #zips: ZipSource | undefined;
  readonly #maxBytes: number;
  readonly #unzipper: (() => ZipWork) | undefined;

  /**
   * `npm` and `maxBytes` are the packaging settings (`FNLOOM_NPM`, `FNLOOM_PACKAGE_MAX`); `unzipper` unpacks package
   * zips (worker tasks), in this process when absent.
   */
  constructor(options: { npm: string; maxBytes: number; git?: string; zips?: ZipSource; unzipper?: () => ZipWork }) {
    this.#npm = options.npm;
    this.#git = options.git ?? 'git';
    this.#zips = options.zips;
    this.#maxBytes = options.maxBytes;
    this.#unzipper = options.unzipper;
  }

  async fetch(source: InstallSource, dir: string): Promise<SystemPackage> {
    if ('path' in source) { return this.describe(resolve(source.path)); }
    if ('package' in source) {
      await run(this.#npm, ['install', '--prefix', dir, '--omit=dev', '--no-save', `${source.package}@${source.version}`], await this.#npmOptions(dir));
      return this.describe(join(dir, 'node_modules', ...source.package.split('/')));
    }
    if ('zip' in source) { return this.#unpack(source.zip, dir); }
    await run(this.#git, ['clone', '--depth', '1', '--branch', source.ref, source.git, dir]);
    await run(this.#npm, ['install', '--omit=dev'], { cwd: dir, ...await this.#npmOptions(dir) });
    return this.describe(dir);
  }

  async describe(dir: string): Promise<SystemPackage> {
    const manifest = await readManifest(dir);
    return { manifest, entry: resolve(dir, manifest.server.entry), dir };
  }

  /** Unpack a checked package zip into `dir` and install the npm packages its bundle left out. */
  async #unpack(hash: string, dir: string): Promise<SystemPackage> {
    if (this.#zips === undefined) { throw new PackageError(['this hub was not given a place to read package zips from']); }
    const entries = await (this.#unzipper?.() ?? INLINE_ZIPS).unzip({ bytes: await this.#zips.bytes(hash), hash }, this.#maxBytes);
    const checked = readPackage(entries);
    await writeTree(entries, dir);
    // a built server is an ES module (`server/main.js`): say so, or Node under the tsx loader reads it as CommonJS
    // when the data folder has no `"type": "module"` package.json above it (only the repository's has one)
    if (!entries.some((entry) => entry.path === 'package.json')) {
      await writeFile(join(dir, 'package.json'), `${JSON.stringify({ private: true, type: 'module' }, null, 2)}\n`);
    }
    await this.installPackages(dir, Object.entries(checked.manifest.server.external).map(([name, range]) => `${name}@${range}`));
    return this.describe(dir);
  }

  /**
   * `npm install` packages (`name@range`) into a folder's `node_modules`, left off its package.json: a zip system's
   * `server.external`, or the drivers an external store needs (`stores/drivers.ts`).
   */
  async installPackages(dir: string, specs: readonly string[]): Promise<void> {
    if (specs.length === 0) { return; }
    await run(this.#npm, ['install', '--prefix', dir, '--omit=dev', '--no-save', '--no-package-lock', ...specs], await this.#npmOptions(dir));
  }

  /** How npm runs for a folder: HOME is the folder's own (`packageHome`), made first. */
  async #npmOptions(dir: string): Promise<{ shell: boolean; env: NodeJS.ProcessEnv }> {
    const home = packageHome(dir);
    await mkdir(home, { recursive: true });
    return { shell: process.platform === 'win32', env: { ...process.env, HOME: home } };
  }
}
