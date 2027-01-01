/**
 * `npm run desktop:linux [-- --skip-build] [--skip-smoke]`: builds the Linux AppImage and deb in a Docker container and
 * smoke-tests the AppImage in another (xvfb), from any computer with Docker running Linux containers, the release
 * workflow's Windows runner included (there is no Linux runner).
 *
 * 1. Stages what the build needs into a temp folder: this package without node_modules or earlier output, the root
 *    package.json (the version), the app's npm tarball from `.release/` (`npm run release:pack` makes it), and the
 *    workspace modules the app's code imports (`WORKSPACE_MODULES`), as `node_modules/@fnloom/<name>` the way the
 *    root install links them.
 * 2. Builds in `node` on Debian (`IMAGE`): `npm ci` here, then `scripts/dist.mjs --linux`, which stages the Linux hub
 *    runtime and runs electron-builder. The installers land in `release/` (`fnloom-<version>-linux-x86_64.AppImage`,
 *    `fnloom-<version>-linux-amd64.deb`, `latest-linux.yml`).
 * 3. Smoke-tests the AppImage: extracted (no FUSE in a container), started under xvfb by `scripts/smoke.mjs` with
 *    Playwright (`--executable`), which checks the app starts its own hub on a free port, opens signed in, and leaves
 *    no process behind when it quits. Screenshots go to `release/linux-smoke/`.
 *
 * Plain Node, no dependencies; Docker is the only requirement.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** The build and smoke image: Node on Debian, pinned. */
const IMAGE = 'node:22.20.0-bookworm';
/** Playwright for the smoke test (its Electron support needs no browsers). */
const PLAYWRIGHT = 'playwright@1.64.1';

/**
 * The workspace modules the app's code imports (`@fnloom/<package>/<export>`), each a self-contained file: staged
 * with their package's `exports` entry, since the container installs this package alone.
 */
const WORKSPACE_MODULES = [{ pkg: 'hub', exports: './runtime' }, { pkg: 'core', exports: './version-order' }];

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(root, '..', '..');
const { values } = parseArgs({ options: { 'skip-build': { type: 'boolean', default: false }, 'skip-smoke': { type: 'boolean', default: false } } });
const version = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;
const release = join(root, 'release');

/** Docker with a host folder mounted at /work (a Windows path works as it is with Docker Desktop). */
function docker(work, script) {
  execFileSync('docker', ['run', '--rm', '-v', `${work}:/work`, IMAGE, 'bash', '-euo', 'pipefail', '-c', script], { stdio: 'inherit' });
}

if (!values['skip-build']) {
  const tarball = join(repo, '.release', `fnloom-${version}.tgz`);
  if (!existsSync(tarball)) { throw new Error(`${tarball} is missing: npm run release:pack first`); }
  const stage = mkdtempSync(join(tmpdir(), 'fnloom-linux-build-'));
  const skip = new Set(['node_modules', 'release', 'dist', 'runtime']);
  cpSync(root, join(stage, 'packages', 'desktop'), { recursive: true, filter: (source) => !skip.has(source.split(/[\\/]/).pop() ?? '') });
  cpSync(join(repo, 'package.json'), join(stage, 'package.json'));
  mkdirSync(join(stage, '.release'), { recursive: true });
  cpSync(tarball, join(stage, '.release', `fnloom-${version}.tgz`));
  for (const { pkg, exports } of WORKSPACE_MODULES) {
    const source = JSON.parse(readFileSync(join(repo, 'packages', pkg, 'package.json'), 'utf8'));
    const file = source.exports?.[exports];
    if (typeof file !== 'string') { throw new Error(`@fnloom/${pkg} exports no ${exports}`); }
    const to = join(stage, 'node_modules', '@fnloom', pkg);
    mkdirSync(dirname(join(to, file)), { recursive: true });
    cpSync(join(repo, 'packages', pkg, file), join(to, file));
    const staged = existsSync(join(to, 'package.json')) ? JSON.parse(readFileSync(join(to, 'package.json'), 'utf8')) : { name: source.name, version: source.version, type: source.type, exports: {} };
    staged.exports[exports] = file;
    writeFileSync(join(to, 'package.json'), JSON.stringify(staged, null, 2));
  }
  console.info('desktop.linux.build', { stage, image: IMAGE, version });
  // built inside the container's own disk (a mounted Windows folder is slow and has no symlinks), copied back after
  docker(stage, [
    'apt-get update -qq && apt-get install -y -qq --no-install-recommends fakeroot dpkg >/dev/null',
    'cp -r /work /build && cd /build/packages/desktop',
    'npm ci --no-audit --no-fund',
    'node scripts/dist.mjs --linux',
    // the runtime bundle (the hub installed Linux hubs update to), from the runtime dist.mjs just staged
    'node scripts/runtime-bundle.mjs --platform linux --arch x64 --out release',
    'mkdir -p /work/out && cp release/*.AppImage release/*.deb release/latest-linux.yml release/fnloom-runtime-*.tar.gz /work/out/',
    'chmod -R a+rw /work/out',
  ].join(' && '));
  mkdirSync(release, { recursive: true });
  for (const name of readdirSync(join(stage, 'out'))) { cpSync(join(stage, 'out', name), join(release, name)); }
  rmSync(stage, { recursive: true, force: true });
  console.info('desktop.linux.built', { files: readdirSync(release).filter((name) => name.includes('linux') || name.endsWith('.deb') || name.endsWith('.AppImage')) });
}

if (!values['skip-smoke']) {
  const appImage = readdirSync(release).find((name) => name.endsWith('.AppImage') && name.includes(version));
  if (appImage === undefined) { throw new Error(`no fnloom-${version} AppImage in ${release}: build it first`); }
  const shots = join(release, 'linux-smoke');
  rmSync(shots, { recursive: true, force: true });
  mkdirSync(shots, { recursive: true });
  console.info('desktop.linux.smoke', { appImage });
  // Electron's libraries and xvfb; the AppImage extracted (no FUSE here); Chromium's sandbox needs a non-root user,
  // so the app runs as `node` (the image's own user)
  docker(root, [
    'apt-get update -qq && apt-get install -y -qq --no-install-recommends xvfb xauth libgtk-3-0 libnss3 libgbm1 libasound2 libxss1 libxtst6 libatk-bridge2.0-0 libdrm2 libxkbcommon0 libsecret-1-0 procps >/dev/null',
    `mkdir -p /smoke && cp /work/release/${appImage} /smoke/app.AppImage && cp /work/scripts/smoke.mjs /smoke/ && chown -R node:node /smoke`,
    // the screenshots are copied out whether the smoke passed or not, and its exit code is the container's
    `status=0; su node -c "cd /smoke && chmod +x app.AppImage && ./app.AppImage --appimage-extract >/dev/null && npm install --prefix /smoke/pw --no-save --no-audit --no-fund ${PLAYWRIGHT} >/dev/null && NODE_PATH=/smoke/pw/node_modules xvfb-run -a node smoke.mjs --executable /smoke/squashfs-root/fnloom --no-sandbox --shots /smoke/shots" || status=$?; cp -r /smoke/shots/. /work/release/linux-smoke/ 2>/dev/null || true; exit $status`,
  ].join(' && '));
  console.info('desktop.linux.smoked', { shots });
}
