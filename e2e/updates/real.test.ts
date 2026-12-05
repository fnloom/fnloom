/**
 * A real update on this computer (`FNLOOM_REAL_UPDATE=1 npm run test:updates -- real`): two versions of this checkout
 * packed as releases (`0.10.0-dev` and `0.10.0-dev.1`, `pack.ts --version`, the repository's package.json untouched),
 * each made into this platform's runtime bundle the way the release does it (`prepare-runtime.mjs`: the official
 * Node.js and the package's production dependencies; `runtime-bundle.mjs`), published on a local update server signed
 * with a test key made here (never a real one). The launcher runs the first one's runtime (staged as an update would
 * stage it: linked and tried); through the web API the hub finds the second, checks it, installs it, stops briefly,
 * and comes back on it with its data, `runtimes/current.json` naming it.
 *
 * It downloads Node.js (cached in `packages/desktop/.cache`) and installs the package's dependencies from npm twice,
 * so it takes many minutes and needs the network: it runs only with `FNLOOM_REAL_UPDATE=1`. It needs the web app built
 * (`npm run build -w @fnloom/web`; built here when missing). Ports 4657–4658 (`ports.ts`), a temporary folder (on the
 * drive `TEMP` names).
 */
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compareVersions, type UpdatesView } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signIn, waitFor } from '../../scripts/hub-client.ts';
import { buildUpdater } from '../../scripts/release/updater.ts';
import { fsConfig, startStack, type Stack } from '../../scripts/stack.ts';
import { bundleName } from '../../packages/desktop/scripts/runtime-bundle.mjs';
import { readCurrent, stageRuntime, writeCurrent } from '../../packages/hub/src/updates/stage.ts';
import { testPort } from './ports.ts';

const RUN = process.env['FNLOOM_REAL_UPDATE'] === '1';
const FEED_PORT = testPort(4657, 7);
const HUB_PORT = testPort(4658, 8);
const A = '0.10.0-dev';
const B = '0.10.0-dev.1';
const ADMIN = { email: 'real-update@example.com', password: 'real-update-password' };
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const DESKTOP = join(REPO, 'packages', 'desktop');
const PLATFORM = `${process.platform}-${process.arch}`;
const KEY_ID = 'test-only-real-update';

const root = RUN ? mkdtempSync(join(tmpdir(), 'fnloom-real-update-')) : '';
const data = join(root, 'data');
const feed = join(root, 'feed');
const log = join(root, 'real.log');
const url = `http://127.0.0.1:${String(HUB_PORT)}`;
const base = `http://127.0.0.1:${String(FEED_PORT)}`;
const pair = generateKeyPairSync('ed25519');
let server: Server | undefined;
let stack: Stack | undefined;
let signedIn: Awaited<ReturnType<typeof signIn>> | undefined;

const hashes = (bytes: Buffer) => ({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), sha512: createHash('sha512').update(bytes).digest('base64') });
const signed = (path: string, bytes: Buffer): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
  writeFileSync(`${path}.sig`, sign(null, bytes, pair.privateKey).toString('base64'));
};

/** Run a step, its output into the log. */
function step(what: string, command: string, args: readonly string[]): void {
  appendFileSync(log, `\n== ${what}: ${command} ${args.join(' ')}\n`);
  const out = execFileSync(command, [...args], { cwd: REPO, shell: command === 'npm', encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, env: { ...process.env, npm_config_update_notifier: 'false' } });
  appendFileSync(log, out);
}

/** Pack a version of this checkout and make this platform's runtime bundle of it; returns the bundle's path. */
function release(version: string): string {
  const out = join(root, 'pack', version);
  step(`pack ${version}`, process.execPath, [join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/release/pack.ts', '--skip-build', '--version', version, '--out', out]);
  // staged in this test's folder, never the desktop package's build/ (another build or test may be using it)
  const staged = join(root, 'runtime', version);
  step(`runtime ${version}`, process.execPath, [join(DESKTOP, 'scripts', 'prepare-runtime.mjs'), '--tarball', join(out, `fnloom-${version}.tgz`), '--out', staged]);
  const files = join(feed, 'files', version);
  step(`bundle ${version}`, process.execPath, [join(DESKTOP, 'scripts', 'runtime-bundle.mjs'), '--version', version, '--from', staged, '--out', files]);
  return join(files, bundleName(version, process.platform, process.arch));
}

/** Publish B on the local update server: its manifest (the runtime bundle, the installer and checker), signed. */
async function publish(version: string, bundle: string): Promise<void> {
  const files = join(feed, 'files', version);
  const built = await buildUpdater(files, version);
  const artifacts = [
    { id: 'updater', name: 'updater.mjs', url: `${base}/files/${version}/updater.mjs`, ...hashes(readFileSync(built.updater)) },
    { id: 'checker', name: 'check.mjs', url: `${base}/files/${version}/check.mjs`, ...hashes(readFileSync(built.checker)) },
    { id: `runtime-${PLATFORM}`, name: bundleName(version, process.platform, process.arch), url: `${base}/files/${version}/${bundleName(version, process.platform, process.arch)}`, platform: process.platform, arch: process.arch, ...hashes(readFileSync(bundle)) },
  ];
  const manifest = {
    format: 1, product: 'fnloom', version, channel: 'beta', date: '2026-12-05T00:00:00Z', keyId: KEY_ID,
    notes: { title: `fnloom ${version}`, summary: 'A real update test.', items: [{ kind: 'new', text: 'The next build.' }] },
    update: {
      fromAtLeast: A, rolling: false, frontendRefresh: 'soft', apiEpoch: 1, apiAccepts: [1], schema: { epoch: 1, readsFrom: 0, minReader: 1 },
      destructive: [], actions: [], systems: { protocol: { min: 1, max: 2 } }, runtime: { nodeRange: '>=22' },
      updater: { capabilities: ['read', 'intake', 'drain', 'backup', 'migrate', 'instances', 'ask', 'progress'] },
    },
    artifacts,
  };
  signed(join(feed, 'releases', version, 'manifest.json'), Buffer.from(JSON.stringify(manifest)));
  const index = { format: 1, channel: 'beta', latest: version, versions: [{ version, date: '2026-12-05', fromAtLeast: A, rolling: false, frontendRefresh: 'soft', destructive: false, actions: 0, title: version }], generatedAt: '2026-12-05' };
  signed(join(feed, 'channels', 'beta.json'), Buffer.from(JSON.stringify(index)));
}

/** A web API call by name, signing in again after the hub restarted. */
async function call<T>(name: string, body: object = {}): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      signedIn ??= await signIn(url, ADMIN);
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the test calls endpoints by name; the hub checks each body
      const hub = signedIn.hub as unknown as { call(name: string, body: object, options: { transport: 'http' }): Promise<T> };
      return await hub.call(name, body, { transport: 'http' });
    } catch (error) {
      signedIn?.close();
      signedIn = undefined;
      if (attempt >= 1) throw error;
    }
  }
}

describe.skipIf(!RUN)('a real update of this computer\'s hub', () => {
  beforeAll(async () => {
    expect(compareVersions(B, A)).toBeGreaterThan(0);
    mkdirSync(data, { recursive: true });
    if (!existsSync(join(REPO, 'packages', 'web', 'dist', 'index.html'))) step('web build', 'npm', ['run', 'build', '-w', '@fnloom/web']);
    const bundleA = release(A);
    const bundleB = release(B);
    // A, staged as an update stages a runtime (linked, tried, verified), is what the launcher starts
    const bytesA = readFileSync(bundleA);
    const pathA = await stageRuntime({ data, version: A, artifact: { id: `runtime-${PLATFORM}`, name: bundleName(A, process.platform, process.arch), url: pathToFileURL(bundleA).href, mirrors: [], ...hashes(bytesA) }, manifestSha256: 'seeded', hubVersion: A, smokeTimeout: 60_000 });
    writeCurrent(data, { version: A, path: pathA, manifestSha256: 'seeded', since: Date.now() });
    await publish(B, bundleB);
    writeFileSync(join(root, 'keys.json'), JSON.stringify([{ keyId: KEY_ID, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]));
    server = createServer((request, response) => {
      const path = join(feed, decodeURIComponent((request.url ?? '/').replace(/^\/updates\/v1/, '').split('?')[0] ?? ''));
      if (!path.startsWith(feed) || !existsSync(path)) { response.writeHead(404).end(); return; }
      response.writeHead(200).end(readFileSync(path));
    });
    await new Promise<void>((resolve) => server?.listen(FEED_PORT, '127.0.0.1', resolve));
    stack = await startStack({
      port: HUB_PORT, data, admin: ADMIN, build: false, watch: false, only: new Set(['hub']),
      systems: { fs: fsConfig(root, 'files', 'none'), embedder: { url: undefined } }, hubCwd: root, timeout: 600_000, updates: { version: A },
      hubEnv: {
        FNLOOM_HOST: '127.0.0.1', FNLOOM_HTTPS: 'false', FNLOOM_LOG_FILES: 'false', FNLOOM_EXTENSIONS: '',
        FNLOOM_UPDATES_URL: `${base}/updates/v1`, FNLOOM_UPDATES_KEYS: join(root, 'keys.json'), FNLOOM_UPDATE_DRAIN: '20000',
      },
      output: (component, line) => { appendFileSync(log, `${component} ${line}\n`); },
    });
    await call('setHubName', { name: 'Kept through a real update' });
  }, 3_600_000);

  afterAll(async () => {
    signedIn?.close();
    await stack?.stop().catch(() => undefined);
    await new Promise<void>((resolve) => { if (server === undefined) resolve(); else server.close(() => { resolve(); }); });
    if (process.env['FNLOOM_KEEP_TEST_DATA'] !== '1') rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    else console.info(`kept ${root} (log: ${log})`);
  }, 300_000);

  it(`runs ${A} from its runtime, finds ${B}, installs it, and comes back on it with the data kept`, async () => {
    const before = await call<UpdatesView>('updates');
    expect(before.version).toBe(A);
    await call('setUpdateSettings', { channel: 'beta' });
    const found = await call<UpdatesView>('checkUpdates');
    expect(found.lastCheck?.ok).toBe(true);
    expect(found.available?.version).toBe(B);
    const checked = await call<UpdatesView>('checkCompatibility');
    expect(checked.report?.verdict).not.toBe('block');
    await call('installUpdate', { version: B });
    // a check that warns asks the person first: say go ahead
    const view = await waitFor(`the hub to be on ${B}`, async () => {
      const seen = await call<UpdatesView>('updates').catch(() => undefined);
      const ask = seen?.asks[0];
      if (ask !== undefined) await call('answerUpdateAsk', { ask: ask.id, answer: 'install' }).catch(() => undefined);
      if (seen?.history[0]?.state === 'failed') throw new Error(`the update failed: ${seen.history[0].outcome ?? ''}`);
      return seen?.version === B && seen.history[0]?.state === 'done' ? seen : undefined;
    }, { timeout: 1_200_000, every: 3_000 });
    expect(view.runtime?.version).toBe(B);
    expect(readCurrent(data)).toMatchObject({ version: B, previous: { version: A } });
    expect(existsSync(join(data, 'runtimes', B, '.verified'))).toBe(true);
    const identity = await call<{ name: string }>('identity');
    expect(identity.name).toBe('Kept through a real update');
  }, 1_500_000);
});
