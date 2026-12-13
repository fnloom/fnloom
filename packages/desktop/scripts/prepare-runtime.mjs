/**
 * `npm run runtime -w …` / `node scripts/prepare-runtime.mjs [--platform win32|darwin|linux] [--arch x64|arm64]
 * [--tarball <fnloom-x.y.z.tgz>] [--out <folder>]`: stages what the installed app runs the hub with, in
 * `build/runtime/<platform>-<arch>/` (electron-builder copies it into the app's resources as `runtime/`), or `--out`:
 *
 *   node/     the official Node.js build (NODE_VERSION) for that platform, checked against nodejs.org's SHASUMS256
 *   fnloom/   the `fnloom` npm package (`npm run release:pack` makes the tarball in `.release/`), with its
 *             production dependencies installed by that Node.js's own npm, so native modules (better-sqlite3,
 *             sqlite-vec) match the Node.js that runs them
 *
 * The package's links from `node_modules/@fnloom/*` to its own folders are removed: the `fnloom` command makes them
 * again where the app is installed (`scripts/release/link.cjs`), as a directory junction on Windows, which can't be
 * moved. On macOS and Linux they are relative symbolic links, which can, so they are kept.
 *
 * Downloads are kept in `.cache/` and reused.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** The Node.js the hub runs on inside the app (an LTS line that meets the package's `engines`). */
export const NODE_VERSION = '24.22.3';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const repo = join(root, '..', '..');
const { values } = parseArgs({ options: { platform: { type: 'string' }, arch: { type: 'string' }, tarball: { type: 'string' }, out: { type: 'string' } } });
const platform = values.platform ?? process.platform;
const arch = values.arch ?? process.arch;
if (!['win32', 'darwin', 'linux'].includes(platform)) { throw new Error(`unsupported platform ${platform}`); }
if (!['x64', 'arm64'].includes(arch)) { throw new Error(`unsupported arch ${arch}`); }

const cache = join(root, '.cache');
const out = values.out === undefined ? join(root, 'build', 'runtime', `${platform}-${arch}`) : resolve(values.out);
mkdirSync(cache, { recursive: true });
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

/** The tar that reads zip files too: Windows' own bsdtar (Git's GNU tar doesn't). */
const TAR = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

async function download(url, file) {
  if (existsSync(file)) { return file; }
  console.info('desktop.runtime.download', { url });
  const response = await fetch(url);
  if (!response.ok) { throw new Error(`${url}: ${response.status}`); }
  writeFileSync(`${file}.part`, Buffer.from(await response.arrayBuffer()));
  rmSync(file, { force: true });
  writeFileSync(file, readFileSync(`${file}.part`));
  rmSync(`${file}.part`, { force: true });
  return file;
}

// ---- Node.js ----
const os = { win32: 'win', darwin: 'darwin', linux: 'linux' }[platform];
const ext = platform === 'win32' ? 'zip' : platform === 'darwin' ? 'tar.gz' : 'tar.xz';
const base = `node-v${NODE_VERSION}-${os}-${arch}`;
const dist = `https://nodejs.org/dist/v${NODE_VERSION}`;
const sums = readFileSync(await download(`${dist}/SHASUMS256.txt`, join(cache, `node-v${NODE_VERSION}-SHASUMS256.txt`)), 'utf8');
const archive = await download(`${dist}/${base}.${ext}`, join(cache, `${base}.${ext}`));
const expected = sums.split('\n').map((line) => line.trim().split(/\s+/)).find(([, name]) => name === `${base}.${ext}`)?.[0];
const actual = createHash('sha256').update(readFileSync(archive)).digest('hex');
if (expected === undefined || expected !== actual) {
  rmSync(archive, { force: true });
  throw new Error(`${base}.${ext} doesn't match nodejs.org's checksum (expected ${String(expected)}, got ${actual})`);
}
const nodeDir = join(out, 'node');
mkdirSync(nodeDir, { recursive: true });
execFileSync(TAR, ['-xf', archive, '-C', nodeDir, '--strip-components=1'], { stdio: 'inherit' });
// headers and docs are for building native modules and reading; the app does neither
for (const extra of ['include', 'share', 'CHANGELOG.md', 'README.md']) { rmSync(join(nodeDir, extra), { recursive: true, force: true }); }
const node = platform === 'win32' ? join(nodeDir, 'node.exe') : join(nodeDir, 'bin', 'node');
const npmCli = platform === 'win32' ? join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js') : join(nodeDir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');

// ---- the fnloom package ----
function newestTarball() {
  const dir = join(repo, '.release');
  // the app's tarball (fnloom-x.y.z.tgz), not the libraries' (fnloom-core-x.y.z.tgz, ...)
  const found = existsSync(dir) ? readdirSync(dir).filter((name) => /^fnloom-\d.*\.tgz$/.test(name)).map((name) => join(dir, name)) : [];
  found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (found[0] === undefined) { throw new Error('No fnloom tarball in .release/: run npm run release:pack first (or pass --tarball)'); }
  return found[0];
}
const tarball = resolve(values.tarball ?? newestTarball());
const fnloomDir = join(out, 'fnloom');
mkdirSync(fnloomDir, { recursive: true });
execFileSync(TAR, ['-xzf', tarball, '-C', fnloomDir, '--strip-components=1'], { stdio: 'inherit' });

// only the very node this machine runs natively: an Intel node under Rosetta (darwin-x64 on Apple silicon) crashed
// partway through the install ("async hook stack has become corrupted", 0.13.0), so a cross-arch install runs this
// script's own node with `--cpu`/`--os` and `npm_config_arch`, which fetch the target's native builds all the same
const runsHere = platform === process.platform && arch === process.arch;
// prebuild-install (better-sqlite3) reads the target architecture from npm_config_arch when it isn't this machine's
// and when the bundled node runs here, it comes first on PATH: install scripts (prebuild-install) run `node` from PATH and
// fetch the native build for that node's version, which must be the bundled one, not whichever node runs this script
const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
const npmEnv = {
  ...process.env, npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false', ...(arch === process.arch ? {} : { npm_config_arch: arch }),
  ...(runsHere ? { [pathKey]: `${dirname(node)}${process.platform === 'win32' ? ';' : ':'}${process.env[pathKey] ?? ''}` } : {}),
};
console.info('desktop.runtime.install', { tarball, into: fnloomDir });
execFileSync(runsHere ? node : process.execPath, [npmCli, 'install', '--omit=dev', '--no-package-lock', '--cpu', arch, '--os', platform], { cwd: fnloomDir, stdio: 'inherit', env: npmEnv });

if (platform === 'win32') {
  // both scopes: the package links its folders as @fnloom/* and under the old @harness/* name too (link.cjs); a junction // rename-scope: keep
  // left here would point back at this staging folder, and the installed app would load its code twice
  for (const scope of ['@fnloom', '@harness']) { // rename-scope: keep
    const links = join(fnloomDir, 'node_modules', scope);
    if (!existsSync(links)) { continue; }
    for (const name of readdirSync(links)) {
      const link = join(links, name);
      // only links (rmdir removes a junction itself, never what it points at); a real folder here would be a dependency
      if (lstatSync(link).isSymbolicLink()) { rmdirSync(link); }
    }
  }
}

console.info('desktop.runtime.ready', { platform, arch, node: NODE_VERSION, out, size: `${(folderSize(out) / 1024 / 1024).toFixed(0)} MB` });

function folderSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) { continue; }
    total += entry.isDirectory() ? folderSize(path) : statSync(path).size;
  }
  return total;
}
