/**
 * An update through the product (`npm run test:updates`): a hub run by the launcher (`fnloom start`'s updatable hub) at
 * version A finds version B on a local update server (signed with a test key made here, never a real one), checks it,
 * downloads and verifies its runtime, asks the person who installs it through the app, backs up, stops briefly (its releases say they can't roll), and
 * comes back on B with its data intact. And the ways it must not go wrong, each leaving the hub on A: a bad signature,
 * a damaged download, a check that blocks, and a new version that doesn't start. Then going back: refused from B to A
 * (B changed data A can't read), and done from C to B (C changed none), B's runtime starting again.
 *
 * The runtime bundles run this checkout's hub under another version number (`versioned-hub.ts`), so the test proves the
 * update's mechanics, not a real older release. Ports 4651–4652 (`ports.ts`), a temporary data folder.
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UpdatesView } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signIn, waitFor } from '../../scripts/hub-client.ts';
import { buildUpdater } from '../../scripts/release/updater.ts';
import { fsConfig, startStack, type Stack } from '../../scripts/stack.ts';
import { packTarGz } from '../../packages/hub/src/updates/tar.ts';
import { testPort } from './ports.ts';

const FEED_PORT = testPort(4651, 4);
const HUB_PORT = testPort(4652, 5);
const ADMIN = { email: 'updates@example.com', password: 'updates-password' };
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const TSX = join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const VERSIONED = fileURLToPath(new URL('./versioned-hub.ts', import.meta.url));
const A = '0.0.0';

const root = mkdtempSync(join(tmpdir(), 'fnloom-update-'));
const data = join(root, 'data');
const feed = join(root, 'feed');
const log = join(root, 'stack.log');
const url = `http://127.0.0.1:${String(HUB_PORT)}`;
const base = `http://127.0.0.1:${String(FEED_PORT)}`;
const pair = generateKeyPairSync('ed25519');
const KEY_ID = 'test-only-key';
let server: Server;
let stack: Stack;

const signed = (path: string, bytes: Buffer, good = true): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
  writeFileSync(`${path}.sig`, sign(null, good ? bytes : Buffer.from('something else'), pair.privateKey).toString('base64'));
};
const hashes = (bytes: Buffer) => ({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), sha512: createHash('sha512').update(bytes).digest('base64') });

/** Publish one version on the local update server as the only one in the channel. */
async function publish(version: string, options: { runtime?: 'ok' | 'fails' | 'none' | 'damaged'; destructive?: boolean; badIndex?: boolean } = {}): Promise<void> {
  const files = join(feed, 'files', version);
  const built = await buildUpdater(files, version);
  const artifacts: unknown[] = [
    { id: 'updater', name: 'updater.mjs', url: `${base}/files/${version}/updater.mjs`, ...hashes(readFileSync(built.updater)) },
    { id: 'checker', name: 'check.mjs', url: `${base}/files/${version}/check.mjs`, ...hashes(readFileSync(built.checker)) },
  ];
  const kind = options.runtime ?? 'ok';
  if (kind !== 'none') {
    const dir = join(root, 'bundles', version);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'runtime.json'), JSON.stringify({
      format: 1, version, hub: [TSX, VERSIONED], env: { FNLOOM_TEST_HUB_VERSION: version, ...(kind === 'fails' ? { FNLOOM_TEST_HUB_FAIL: '1' } : {}) },
    }));
    const bytes = packTarGz(dir);
    const name = `fnloom-runtime-${version}.tar.gz`;
    writeFileSync(join(files, name), bytes);
    artifacts.push({ id: `runtime-${process.platform}-${process.arch}`, name, url: `${base}/files/${version}/${name}`, ...hashes(bytes), ...(kind === 'damaged' ? { sha512: hashes(Buffer.from('other')).sha512 } : {}) });
  }
  const manifest = {
    format: 1, product: 'fnloom', version, channel: 'stable', date: '2026-12-04T00:00:00Z', keyId: KEY_ID,
    notes: { title: `Test release ${version}`, summary: 'For the update test.', items: [{ kind: 'new', text: 'Something new.' }] },
    update: {
      fromAtLeast: A, rolling: false, rollingWhy: 'The update test checks the short stop.', frontendRefresh: 'soft', apiEpoch: 1, apiAccepts: [1], schema: { epoch: 1, readsFrom: 0, minReader: 1 },
      destructive: options.destructive === true ? [{ id: 'old-notes', what: 'Old notes become documents.', probe: 'sessions.count', keepsCopy: 'A copy is kept.' }] : [],
      actions: [{ id: 'look', when: 'after', who: 'admin', text: 'Have a look at what changed.' }],
      systems: { protocol: { min: 1, max: 2 } }, runtime: { nodeRange: '>=22' },
      updater: { capabilities: ['read', 'intake', 'drain', 'backup', 'migrate', 'instances', 'ask', 'progress'] },
    },
    artifacts,
  };
  signed(join(feed, 'releases', version, 'manifest.json'), Buffer.from(JSON.stringify(manifest)));
  const index = { format: 1, channel: 'stable', latest: version, versions: [{ version, date: '2026-12-04', fromAtLeast: A, rolling: false, frontendRefresh: 'soft', destructive: false, actions: 1, title: version }], generatedAt: '2026-12-04' };
  signed(join(feed, 'channels', 'stable.json'), Buffer.from(JSON.stringify(index)), options.badIndex !== true);
}

/** One sign-in, made again when a call fails (the hub restarts during an update; sign-ins are rate limited). */
let signedIn: Awaited<ReturnType<typeof signIn>> | undefined;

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

/** Wait for the update in progress to end, and return the view. */
async function finished(): Promise<UpdatesView> {
  return waitFor('the update to end', async () => {
    const view = await call<UpdatesView>('updates').catch(() => undefined);
    return view !== undefined && view.current === undefined && view.history.length > 0 ? view : undefined;
  }, { timeout: 240_000, every: 2_000 });
}

beforeAll(async () => {
  mkdirSync(data, { recursive: true });
  writeFileSync(join(root, 'keys.json'), JSON.stringify([{ keyId: KEY_ID, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]));
  server = createServer((request, response) => {
    const path = join(feed, decodeURIComponent((request.url ?? '/').replace(/^\/updates\/v1/, '').split('?')[0] ?? ''));
    if (!path.startsWith(feed) || !existsSync(path)) { response.writeHead(404).end(); return; }
    response.writeHead(200).end(readFileSync(path));
  });
  await new Promise<void>((resolve) => server.listen(FEED_PORT, '127.0.0.1', resolve));
  stack = await startStack({
    port: HUB_PORT, data, admin: ADMIN, build: false, watch: false, only: new Set(['hub']),
    systems: { fs: fsConfig(root, 'files', 'none'), embedder: { url: undefined } },
    hubEnv: {
      FNLOOM_HOST: '127.0.0.1', FNLOOM_HTTPS: 'false', FNLOOM_LOG_FILES: 'false', FNLOOM_EXTENSIONS: '',
      FNLOOM_UPDATES_URL: `${base}/updates/v1`, FNLOOM_UPDATES_KEYS: join(root, 'keys.json'), FNLOOM_UPDATE_DRAIN: '20000',
    },
    hubCwd: root, timeout: 180_000, updates: { version: A },
    output: (component, line) => { appendFileSync(log, `${component} ${line}\n`); },
  });
  await call('setHubName', { name: 'Kept through updates' });
}, 300_000);

afterAll(async () => {
  signedIn?.close();
  await stack.stop().catch(() => undefined);
  await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  // FNLOOM_KEEP_TEST_DATA=1 keeps the folder (and stack.log) to look at
  if (process.env['FNLOOM_KEEP_TEST_DATA'] !== '1') rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}, 120_000);

describe('an update through the product', () => {
  it('refuses a list of versions with a bad signature', async () => {
    await publish('0.0.1', { badIndex: true });
    const view = await call<UpdatesView>('checkUpdates');
    expect(view.lastCheck?.ok).toBe(false);
    expect(view.lastCheck?.error).toContain("can't be trusted");
    expect(view.available).toBeUndefined();
  });

  it('stays on A when the check blocks (no runtime for this computer)', async () => {
    await publish('0.0.1', { runtime: 'none' });
    const found = await call<UpdatesView>('checkUpdates');
    expect(found.available?.version).toBe('0.0.1');
    await call('installUpdate', { version: '0.0.1' });
    const view = await finished();
    expect(view.history[0]?.state).toBe('failed');
    expect(view.history[0]?.outcome).toContain("can't be installed yet");
    expect(view.version).toBe(A);
  });

  it('stays on A when the download is damaged', async () => {
    await publish('0.0.2', { runtime: 'damaged' });
    await call('checkUpdates');
    await call('installUpdate', { version: '0.0.2' });
    const view = await finished();
    expect(view.history[0]?.state).toBe('failed');
    expect(view.history[0]?.outcome).toContain('damaged');
    expect(view.version).toBe(A);
  });

  it('goes back to A by itself when the new version does not start', async () => {
    await publish('0.0.3', { runtime: 'fails' });
    await call('checkUpdates');
    await call('installUpdate', { version: '0.0.3' });
    const view = await finished();
    expect(view.history[0]?.state).toBe('failed');
    expect(view.history[0]?.outcome).toContain(`back on ${A}`);
    expect(view.version).toBe(A);
  });

  it('installs B after a question answered in the app, with a backup, and comes back on B with the data kept', async () => {
    await publish('0.1.0', { destructive: true });
    await call('checkUpdates');
    const checked = await call<UpdatesView>('checkCompatibility');
    expect(checked.report?.to).toBe('0.1.0');
    expect(checked.report?.verdict).not.toBe('block');
    await call('installUpdate', { version: '0.1.0' });
    const asking = await waitFor('the installer to ask', async () => {
      const view = await call<UpdatesView>('updates');
      return view.asks.length > 0 ? view : undefined;
    }, { timeout: 120_000, every: 1_000 });
    await call('answerUpdateAsk', { ask: asking.asks[0]?.id, answer: 'install' });
    const view = await waitFor('the hub to be on 0.1.0', async () => {
      const seen = await call<UpdatesView>('updates').catch(() => undefined);
      return seen?.version === '0.1.0' && seen.history[0]?.state === 'done' ? seen : undefined;
    }, { timeout: 240_000, every: 2_000 });
    expect(view.history[0]?.backup).toBeDefined();
    expect(existsSync(view.history[0]?.backup ?? '')).toBe(true);
    expect(view.runtime?.version).toBe('0.1.0');
    expect(view.actions.map((a) => a.action.id)).toContain('look');
    const identity = await call<{ name: string }>('identity');
    expect(identity.name).toBe('Kept through updates');
    expect(readdirSync(join(data, 'runtimes'))).toContain('0.1.0');
  });

  it('refuses to go back over a data change, and goes back from C to B when C changed none', async () => {
    // B turned old notes into documents: A can't read that, so going back to A is refused with the reason
    const onB = await call<UpdatesView>('updates');
    expect(onB.rollback).toMatchObject({ ok: false, version: A });
    expect(onB.rollback?.why).toContain('Old notes become documents.');
    await expect(call('rollbackUpdate')).rejects.toThrow();
    // C changes no data
    await publish('0.2.0');
    await call('checkUpdates');
    await call('installUpdate', { version: '0.2.0' });
    const onC = await waitFor('the hub to be on 0.2.0', async () => {
      const seen = await call<UpdatesView>('updates').catch(() => undefined);
      return seen?.version === '0.2.0' && seen.history[0]?.state === 'done' ? seen : undefined;
    }, { timeout: 240_000, every: 2_000 });
    expect(onC.runtime).toMatchObject({ version: '0.2.0', previous: { version: '0.1.0' } });
    expect(onC.rollback).toEqual({ ok: true, version: '0.1.0' });
    // going back answers at once; the launcher stops C and starts B's runtime again
    await call('rollbackUpdate');
    const back = await waitFor('the hub to be back on 0.1.0', async () => {
      const seen = await call<UpdatesView>('updates').catch(() => undefined);
      return seen?.version === '0.1.0' && seen.history[0]?.to === '0.1.0' && seen.history[0].state === 'done' ? seen : undefined;
    }, { timeout: 240_000, every: 2_000 });
    expect(back.history[0]?.outcome).toContain('Went back to 0.1.0');
    expect(back.runtime).toMatchObject({ version: '0.1.0', previous: { version: '0.2.0' } });
    const identity = await call<{ name: string }>('identity');
    expect(identity.name).toBe('Kept through updates');
  });
});
