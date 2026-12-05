/**
 * `npm run release:pack`: the npm packages fnloom is published as, built into `.release/`.
 *
 * The app's package (`fnloom`) keeps the repository's layout, so every relative path in the code works as it does here:
 *
 *   package.json            the configured name and command (root package.json `release.name`, `release.bin`),
 *                           and the third-party runtime dependencies of every workspace that ships as source, at
 *                           the lockfile's versions
 *   README.md, LICENSE      docs/install.md as the README
 *   tsconfig.base.json      what system folders' tsconfig.json extend (`harness system new`, `build`)
 *   packages/{core,sdk,hub,cli,build}   their tracked source, without tests
 *   packages/web            its package.json and the built app (dist/) the hub serves
 *   systems/*               the lightweight premade systems' tracked source, without tests: they run as they are
 *   premade/<name>.zip      the heavy premade systems (`packagedSystems()` in packages/cli/src/premade.ts) as the
 *                           package zips `harness system pack` makes: the server bundled, the npm packages its
 *                           `system.json` lists in `server.external` left out. `harness system install <name>`
 *                           installs the zip and the hub installs those packages into that system's own folder, so
 *                           puppeteer, the Claude Agent SDK and the database drivers never reach its dependencies.
 *   scripts/                the stack (`harness start`) and `release/link.cjs`
 *
 * Inside it, `scripts/release/link.cjs` links `node_modules/@fnloom/<name>` to those folders after install, as npm
 * workspaces do in the repository.
 *
 * The workspaces in the root `release.packages` (`@fnloom/core`, `sdk`, `hub`, `web`) are also packed as packages of
 * their own, for system authors and extensions (`.release/packages/<folder>`): the workspace's tracked source without
 * tests and test-only tooling, the LICENSE and NOTICE, and its `package.json` with the release's version, the other
 * published workspaces pinned to that version, and the repository's links.
 *
 * Only files git tracks are copied (never `.env`, `.harness` or other local data), text files are written with LF line
 * ends (a Windows checkout's CRLF would break the command's `#!` line), and every staged tree is checked for secrets
 * before it is packed. `.release/release.json` lists every tarball, in publishing order, for the release workflow.
 *
 * `--skip-build` packs the web build already in `packages/web/dist`; `--out <dir>` puts the tarballs elsewhere;
 * `--version <x.y.z>` packs under that version instead of package.json's (tests that need two versions of one checkout).
 *
 * Every shipped `package.json` carries the release's day (`released`, `YYYY-MM-DD`): the day of the commit packed (so
 * the npm job and a desktop build run later agree), or `--released <day>`. The hub reads it (`HUB_INFO.released`):
 * a license whose updates end before it doesn't cover this version. A checkout (no `released`) counts as covered.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { LEAVE_OUT, PACKAGES, packagedWorkspaces, sourceFiles, sourceSystems, tracked } from './contents.ts';
import { REPO, releaseConfig } from './config.ts';
import { secretsIn } from './secrets.ts';

/**
 * Runtime dependencies of the workspaces that are not imported at run time by the hub, the CLI or a system: the web
 * app's are compiled into its build.
 */
const BUILD_ONLY_WORKSPACES = new Set(['packages/web']);
/** Optional peers the hub and CLI use at run time: Vite and its Vue plugin build systems' client renderers. */
const RUNTIME_PEERS = ['vite', '@vitejs/plugin-vue', 'vue'] as const;
/** A package.json, as far as packing reads it; every other field is kept as it is. */
const Manifest = z.looseObject({
  name: z.string().optional(),
  description: z.string().optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
  scripts: z.record(z.string(), z.string()).optional(),
  workspaces: z.array(z.string()).optional(),
});
type Manifest = z.infer<typeof Manifest>;

/** The lockfile's installed packages, by path. */
const Lock = z.object({ packages: z.record(z.string(), z.object({ version: z.string().optional() }).loose()) });

/** What `npm pack --json` says it wrote. */
const PackResult = z.object({ filename: z.string(), size: z.number(), unpackedSize: z.number(), entryCount: z.number() }).loose();
/** `npm pack --json`: a list up to npm 11, an object keyed by package name from npm 12 (either way, one entry here). */
const Packed = z.union([z.array(PackResult), z.record(z.string(), PackResult)]).transform((value) => (Array.isArray(value) ? value : Object.values(value)));

const readManifest = (path: string): Manifest => Manifest.parse(JSON.parse(readFileSync(path, 'utf8')));
const writeJson = (path: string, value: unknown): void => { writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };

/** Copy a repository file into the staging folder at the same path. */
function copy(stage: string, path: string): void {
  mkdirSync(dirname(join(stage, path)), { recursive: true });
  cpSync(join(REPO, path), join(stage, path));
}

/** A workspace's `package.json` as it ships: no dev dependencies or scripts. */
function shippedManifest(manifest: Manifest, version: string, day: string): Manifest {
  const { devDependencies: _dev, scripts: _scripts, ...rest } = manifest;
  // the workspaces are 0.0.0 here; shipped, they carry the release's version and day (the hub shows its own)
  return { ...rest, version, released: day };
}

/** The version of a package the lockfile installed at the top of `node_modules`. */
function lockedVersion(lock: z.infer<typeof Lock>, name: string): string {
  const entry = lock.packages[`node_modules/${name}`];
  if (entry?.version === undefined) { throw new Error(`${name} is not in package-lock.json: run npm install`); }
  return entry.version;
}

/** Every workspace's third-party runtime dependencies (and the runtime peers), at the lockfile's versions. */
function runtimeDependencies(workspaces: readonly string[]): Record<string, string> {
  const lock = Lock.parse(JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8')));
  const names = new Set<string>(RUNTIME_PEERS);
  for (const name of Object.keys(readManifest(join(REPO, 'package.json')).dependencies ?? {})) { names.add(name); }
  for (const workspace of workspaces) {
    if (BUILD_ONLY_WORKSPACES.has(workspace)) { continue; }
    for (const name of Object.keys(readManifest(join(REPO, workspace, 'package.json')).dependencies ?? {})) {
      if (!name.startsWith('@fnloom/')) { names.add(name); }
    }
  }
  names.add('tsx');
  return Object.fromEntries([...names].sort().map((name) => [name, lockedVersion(lock, name)]));
}

/** Every file under a folder, relative to it. */
function walk(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path, base) : [relative(base, path).split('\\').join('/')];
  });
}

const { values } = parseArgs({ options: { 'skip-build': { type: 'boolean', default: false }, out: { type: 'string' }, released: { type: 'string' }, version: { type: 'string' } } });
// `--version` packs under another version than package.json's (the update tests pack two versions of one checkout)
const config = values.version === undefined ? releaseConfig() : { ...releaseConfig(), version: z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/).parse(values.version) };
/** The release's day: given, or the day of the commit packed. */
const released = values.released ?? execFileSync('git', ['log', '-1', '--format=%cs'], { cwd: REPO, encoding: 'utf8' }).trim();
if (!/^\d{4}-\d{2}-\d{2}$/.test(released)) { throw new Error(`the release's day (${released}) isn't YYYY-MM-DD: give --released <day>`); }
const out = resolve(values.out ?? join(REPO, '.release'));
const stage = join(out, 'stage');
/** The heavy premade systems, which ship as package zips in `premade/` (not as source, nor in the dependencies). */
const packaged = packagedWorkspaces();
/** The premade systems that ship as source. */
const systems = sourceSystems();

if (!values['skip-build']) {
  execFileSync(process.execPath, [join(REPO, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], { cwd: join(REPO, 'packages', 'web'), stdio: 'inherit' });
}
if (!existsSync(join(REPO, 'packages', 'web', 'dist', 'index.html'))) { throw new Error('packages/web/dist is missing: run npm run build'); }


/** Text files, by extension: written with LF line ends whatever the checkout has. */
const TEXT = /\.(ts|mts|cts|js|mjs|cjs|vue|json|md|css|html|svg|txt|ya?ml)$/;

/** Rewrite every staged text file with LF line ends. */
function toLf(dir: string): void {
  for (const path of walk(dir)) {
    if (!TEXT.test(path)) { continue; }
    const full = join(dir, path);
    const text = readFileSync(full, 'utf8');
    if (text.includes('\r\n')) { writeFileSync(full, text.replaceAll('\r\n', '\n')); }
  }
}

/** Refuse to go on when a staged tree holds anything that looks like a secret. */
function refuseSecrets(dir: string, name: string): void {
  const secrets = secretsIn(dir, [join(REPO, '.env')]);
  if (secrets.length > 0) {
    console.error(`release.pack.refused: ${secrets.length} possible secrets in ${name}\n${secrets.map((s) => `  ${s}`).join('\n')}`);
    process.exit(1);
  }
}

/** One packed tarball, as `release.json` lists it. */
interface PackedTarball { readonly name: string; readonly version: string; readonly tarball: string }

/** `npm pack` a staged folder into `out`. */
function pack(dir: string, name: string): PackedTarball {
  toLf(dir);
  refuseSecrets(dir, name);
  const files = walk(dir);
  const packed = Packed.parse(JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', out], { cwd: dir, encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024 })));
  const result = packed[0];
  if (result === undefined) { throw new Error(`npm pack wrote nothing for ${name}`); }
  if (result.entryCount !== files.length) { console.warn('release.pack.dropped', { name, staged: files.length, packed: result.entryCount }); }
  console.info('release.packed', {
    name, version: config.version, tarball: join(out, result.filename),
    size: `${(result.size / 1024 / 1024).toFixed(2)} MB`, unpacked: `${(result.unpackedSize / 1024 / 1024).toFixed(2)} MB`, files: result.entryCount,
  });
  return { name, version: config.version, tarball: result.filename };
}

/** What every published package's `package.json` says about where it comes from. */
const links = {
  license: config.license,
  repository: { type: 'git', url: `git+${config.release.repository}.git` },
  homepage: config.release.homepage ?? config.release.repository,
  bugs: { url: `${config.release.repository}/issues` },
};

for (const old of existsSync(out) ? readdirSync(out).filter((name) => name.endsWith('.tgz')) : []) { rmSync(join(out, old)); }
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// ---------------------------------------------------------------- the app: `fnloom`
for (const path of sourceFiles()) { copy(stage, path); }
copy(stage, 'packages/web/package.json');
copy(stage, 'NOTICE');
// the built app without its source maps (most of its size, and of no use to someone running it)
cpSync(join(REPO, 'packages', 'web', 'dist'), join(stage, 'packages', 'web', 'dist'), { recursive: true, filter: (source) => !source.endsWith('.map') });
cpSync(join(REPO, 'docs', 'install.md'), join(stage, 'README.md'));
// the heavy premade systems, each packed as `harness system pack` packs any system, built fresh (never a stale dist/)
for (const workspace of packaged) {
  rmSync(join(REPO, workspace, 'dist'), { recursive: true, force: true });
  const zip = join(stage, 'premade', `${workspace.slice('systems/'.length)}.zip`);
  execFileSync(process.execPath, [join(REPO, 'packages', 'cli', 'bin', 'harness.mjs'), 'system', 'pack', workspace, '--skip-typecheck', '--out', zip], { cwd: REPO, stdio: 'inherit' });
}
for (const workspace of [...PACKAGES, 'packages/web', ...systems]) {
  const path = join(stage, workspace, 'package.json');
  writeJson(path, shippedManifest(readManifest(path), config.version, released));
  dropMissingReferences(join(stage, workspace, 'tsconfig.json'));
}

/**
 * A shipped `tsconfig.json` without its project references to folders the package leaves out (the web app ships only
 * its build, so `packages/web` has no tsconfig). Vite follows references when it builds a system's client renderers
 * (fs, schedule, widgets), and a missing one fails the build.
 */
function dropMissingReferences(file: string): void {
  if (!existsSync(file)) { return; }
  const Tsconfig = z.looseObject({ references: z.array(z.looseObject({ path: z.string() })).optional() });
  const parsed = Tsconfig.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  if (!parsed.success || parsed.data.references === undefined) { return; }
  const kept = parsed.data.references.filter((reference) => existsSync(join(dirname(file), reference.path, 'tsconfig.json')));
  if (kept.length !== parsed.data.references.length) { writeJson(file, { ...parsed.data, references: kept }); }
}

const shipped = [...PACKAGES, ...systems];
writeJson(join(stage, 'package.json'), {
  name: config.release.name,
  version: config.version,
  description: config.release.description,
  keywords: config.release.keywords,
  ...links,
  type: 'module',
  engines: config.engines,
  bin: { [config.release.bin]: 'packages/cli/bin/harness.mjs' },
  scripts: { postinstall: 'node scripts/release/link.cjs' },
  dependencies: runtimeDependencies(shipped),
});

const tarballs: PackedTarball[] = [];

// ---------------------------------------------------------------- the libraries: `@fnloom/core`, `sdk`, `hub`, `web`
/** Tracked files a library package leaves out besides tests: its tsconfig (it extends the repository's), and the web app's own pages, build and pictures (only its source ships, for `./extensions`). */
const LIBRARY_LEAVE_OUT = [/(^|\/)tsconfig\.json$/, /^packages\/web\/(?!src\/|package\.json$)/, /\/typetests\//];
const libraries = config.release.packages.map((workspace) => ({ workspace, manifest: readManifest(join(REPO, workspace, 'package.json')) }));
const libraryNames = new Set(libraries.map(({ workspace, manifest }) => manifest.name ?? workspace));
const librariesOut = join(out, 'packages');
rmSync(librariesOut, { recursive: true, force: true });
for (const { workspace, manifest } of libraries) {
  const name = manifest.name ?? workspace;
  const dir = join(librariesOut, workspace.split('/').pop() ?? workspace);
  for (const path of tracked(workspace)) {
    if (LEAVE_OUT.some((pattern) => pattern.test(path)) || LIBRARY_LEAVE_OUT.some((pattern) => pattern.test(path))) { continue; }
    mkdirSync(dirname(join(dir, relative(workspace, path))), { recursive: true });
    cpSync(join(REPO, path), join(dir, relative(workspace, path)));
  }
  cpSync(join(REPO, 'LICENSE'), join(dir, 'LICENSE'));
  cpSync(join(REPO, 'NOTICE'), join(dir, 'NOTICE'));
  if (!existsSync(join(dir, 'README.md'))) {
    writeFileSync(join(dir, 'README.md'), [
      `# ${name}`, '',
      manifest.description ?? '', '',
      `Part of [fnloom](${links.homepage}), the self-building agent harness. Every fnloom package is released together, with`,
      'the same version. It ships its TypeScript source, as fnloom runs it: load it with `tsx`, Vite or Vitest.', '',
      `Source, docs and issues: ${config.release.repository}. License: Apache-2.0.`, '',
    ].join('\n'));
  }
  const { private: _private, bin: _bin, devDependencies: _dev, scripts: _scripts, dependencies, ...rest } = manifest;
  // the other published workspaces at this release's version; anything else as the workspace asks for it
  const pinned = Object.fromEntries(Object.entries(dependencies ?? {}).map(([dep, range]) => [dep, libraryNames.has(dep) ? config.version : range]));
  for (const [dep] of Object.entries(dependencies ?? {})) {
    if (dep.startsWith(`${name.split('/')[0]}/`) && !libraryNames.has(dep)) { throw new Error(`${name} depends on ${dep}, which is not published (add its folder to release.packages)`); }
  }
  writeJson(join(dir, 'package.json'), {
    ...rest,
    name,
    version: config.version,
    released,
    ...links,
    repository: { ...links.repository, directory: workspace },
    engines: config.engines,
    publishConfig: { access: 'public' },
    dependencies: pinned,
  });
  tarballs.push(pack(dir, name));
}

tarballs.push(pack(stage, config.release.name));
writeJson(join(out, 'release.json'), { version: config.version, packages: tarballs });
