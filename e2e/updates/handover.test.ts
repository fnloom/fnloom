/**
 * Rolling updates through the product (`npm run test:updates`): a hub run by the launcher (`fnloom start`'s front door
 * and hub processes) updates to the next version beside itself, with no stop, while people use it. The runtimes run
 * this checkout's hub under other version numbers with a model that needs no network (`handover-hub.ts`), so this
 * proves the handover's mechanics, not a real older release. Ports 4941–4942 (or `FNLOOM_TEST_PORT_BASE` + 9 and 10), a temporary data folder.
 *
 * While it updates to B: a window watches a chat whose agent waits on a slow fn call, a long hub run goes on, a
 * scheduled job fires every 2 seconds and a system (input) is connected. The test proves: the port answered all along;
 * the window's socket moved and it saw the agent's answer, written by B after A handed the run over at its step; the
 * slow call and the long run finished on A, each once; every job occurrence fired once, on B after the switch; the
 * system reconnected to B; A stopped; B is the version that starts next.
 *
 * Then going wrong at each step, each time on a fresh version: a new version that doesn't start (B carries on); an
 * installer killed mid-way (it resumes and finishes); a new version killed after the switch while the old one drains
 * (everyone goes back to the old one, which takes its work back); and the old version killed while it drains (the new
 * one takes over its long run and the update finishes).
 */
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QualifiedName, type RunId, type UpdatesView } from '@fnloom/core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { signIn, waitFor, type SignedIn } from '../../scripts/hub-client.ts';
import { buildUpdater } from '../../scripts/release/updater.ts';
import { clientInfo, finished as runFinished, SessionWatch, textOf } from '../../scripts/session.ts';
import { fsConfig, startStack, type Stack } from '../../scripts/stack.ts';
import { packTarGz } from '../../packages/hub/src/updates/tar.ts';
import { testPort } from './ports.ts';

const FEED_PORT = testPort(4941, 9);
const HUB_PORT = testPort(4942, 10);
const ADMIN = { email: 'handover@example.com', password: 'handover-password' };
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const TSX = join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const HUB = fileURLToPath(new URL('./handover-hub.ts', import.meta.url));
const SLOW = QualifiedName.parse('hub/test_slow');
const A = '0.0.1';

const root = mkdtempSync(join(tmpdir(), 'fnloom-handover-'));
const data = join(root, 'data');
const feed = join(root, 'feed');
const log = join(root, 'stack.log');
const url = `http://127.0.0.1:${String(HUB_PORT)}`;
const base = `http://127.0.0.1:${String(FEED_PORT)}`;
const pair = generateKeyPairSync('ed25519');
const KEY_ID = 'test-only-key';
let server: Server;
let stack: Stack;

const hashes = (bytes: Buffer) => ({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), sha512: createHash('sha512').update(bytes).digest('base64') });
const signed = (path: string, bytes: Buffer): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
  writeFileSync(`${path}.sig`, sign(null, bytes, pair.privateKey).toString('base64'));
};

/** A runtime folder that runs the test hub as `version`. */
function runtimeDir(dir: string, version: string, fails = false): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'runtime.json'), JSON.stringify({ format: 1, version, hub: [TSX, HUB], env: { FNLOOM_TEST_HUB_VERSION: version, ...(fails ? { FNLOOM_TEST_HUB_FAIL: '1' } : {}) } }));
}

/** Publish one version on the local update server as the only one in the channel (rolling). */
async function publish(version: string, options: { fails?: boolean } = {}): Promise<void> {
  const files = join(feed, 'files', version);
  const built = await buildUpdater(files, version);
  const dir = join(root, 'bundles', version);
  runtimeDir(dir, version, options.fails === true);
  const bundle = packTarGz(dir);
  const name = `fnloom-runtime-${version}.tar.gz`;
  writeFileSync(join(files, name), bundle);
  const manifest = {
    format: 1, product: 'fnloom', version, channel: 'stable', date: '2026-12-05T00:00:00Z', keyId: KEY_ID,
    notes: { title: `Test release ${version}`, summary: 'For the handover test.', items: [{ kind: 'new', text: 'Something new.' }] },
    update: {
      fromAtLeast: '0.0.0', rolling: true, frontendRefresh: 'soft', apiEpoch: 1, apiAccepts: [1], schema: { epoch: 1, readsFrom: 0, minReader: 1 },
      destructive: [], actions: [], systems: { protocol: { min: 1, max: 2 } }, runtime: { nodeRange: '>=22' }, frontDoor: { protocol: 1 },
      updater: { capabilities: ['read', 'intake', 'drain', 'backup', 'migrate', 'instances', 'frontdoor', 'ask', 'progress'] },
    },
    artifacts: [
      { id: 'updater', name: 'updater.mjs', url: `${base}/files/${version}/updater.mjs`, ...hashes(readFileSync(built.updater)) },
      { id: 'checker', name: 'check.mjs', url: `${base}/files/${version}/check.mjs`, ...hashes(readFileSync(built.checker)) },
      { id: `runtime-${process.platform}-${process.arch}`, name, url: `${base}/files/${version}/${name}`, ...hashes(bundle) },
    ],
  };
  signed(join(feed, 'releases', version, 'manifest.json'), Buffer.from(JSON.stringify(manifest)));
  const index = { format: 1, channel: 'stable', latest: version, versions: [{ version, date: '2026-12-05', fromAtLeast: '0.0.0', rolling: true, frontendRefresh: 'soft', destructive: false, actions: 0, title: version }], generatedAt: '2026-12-05' };
  signed(join(feed, 'channels', 'stable.json'), Buffer.from(JSON.stringify(index)));
}

/** One sign-in, made again when a call fails. */
let signedIn: SignedIn | undefined;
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

/** The trace lines a log holds. */
const Trace = z.object({ pid: z.number(), version: z.string(), at: z.number(), key: z.string().default(''), run: z.string().default(''), phase: z.string().default(''), step: z.string().default('') });
function traces(file: 'jobs.log' | 'slow.log' | 'model.log'): Array<z.infer<typeof Trace>> {
  const path = join(data, 'handover', file);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((line) => line !== '').map((line) => Trace.parse(JSON.parse(line)));
}

/** The hubs behind the front door now. */
function instances(): Array<{ id: string; version: string; role: string; pid?: number | undefined }> {
  return stack.hub?.instances?.list() ?? [];
}

/** End a process and its children (the test hubs run under tsx, which runs the hub in a child). */
async function kill(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    await new Promise((resolve) => { spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }).on('exit', resolve); });
  } else {
    process.kill(pid, 'SIGKILL');
  }
}

/** Ask for the update, answer its go-ahead if it asks, and wait until it ends; returns the view and the update's row. */
async function install(version: string, during?: (id: string) => Promise<void>): Promise<UpdatesView> {
  await call('checkUpdates');
  await call('installUpdate', { version });
  const id = (await waitFor('the update to start', async () => (await call<UpdatesView>('updates').catch(() => undefined))?.current?.id, { timeout: 60_000, every: 500 }));
  const watching = during?.(id);
  const view = await waitFor('the update to end', async () => {
    const seen = await call<UpdatesView>('updates').catch(() => undefined);
    const ask = seen?.asks[0];
    if (ask !== undefined) await call('answerUpdateAsk', { ask: ask.id, answer: 'install' }).catch(() => undefined);
    const row = seen?.history.find((one) => one.id === id);
    return row !== undefined && ['done', 'failed', 'interrupted', 'cancelled', 'rolled-back', 'done-with-problems'].includes(row.state) ? seen : undefined;
  }, { timeout: 300_000, every: 1_000 });
  await watching;
  return view;
}

/** Windows a scenario opened (closed after it, whatever happened). */
const windows: SignedIn[] = [];
async function open(): Promise<SignedIn> {
  const window = await signIn(url, ADMIN);
  windows.push(window);
  return window;
}

/**
 * After each scenario: its windows close, and the next one starts only once the hub is settled: one hub behind the
 * door, no update under way, and every slow run that started has ended (so one scenario's work never runs into the next).
 */
async function settleScenario(): Promise<void> {
  for (const window of windows.splice(0)) window.close();
  await waitFor('one hub, no update, no slow run going', async () => {
    const one = instances();
    const view = await call<UpdatesView>('updates').catch(() => undefined);
    const slow = traces('slow.log');
    const going = slow.filter((entry) => entry.phase === 'start' && !slow.some((end) => end.phase === 'end' && end.run === entry.run));
    return one.length === 1 && one[0]?.role === 'active' && view !== undefined && view.current === undefined && going.length === 0 ? true : undefined;
  }, { timeout: 300_000, every: 1_000 });
}

/** The port asked every 200 ms all along: what wasn't answered OK. */
const misses: string[] = [];
let asking: NodeJS.Timeout | undefined;

beforeAll(async () => {
  mkdirSync(data, { recursive: true });
  writeFileSync(join(root, 'keys.json'), JSON.stringify([{ keyId: KEY_ID, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() }]));
  server = createServer((request, response) => {
    const path = join(feed, decodeURIComponent((request.url ?? '/').replace(/^\/updates\/v1/, '').split('?')[0] ?? ''));
    if (!path.startsWith(feed) || !existsSync(path)) { response.writeHead(404).end(); return; }
    response.writeHead(200).end(readFileSync(path));
  });
  await new Promise<void>((resolve) => server.listen(FEED_PORT, '127.0.0.1', resolve));
  // A is installed already: a verified runtime that runs the test hub
  const a = join(data, 'runtimes', A);
  runtimeDir(a, A);
  writeFileSync(join(a, '.verified'), JSON.stringify({ manifestSha256: 'seeded', sha512: null, at: Date.now() }));
  writeFileSync(join(data, 'runtimes', 'current.json'), JSON.stringify({ version: A, path: a, manifestSha256: 'seeded', since: Date.now() }));
  stack = await startStack({
    port: HUB_PORT, data, admin: ADMIN, build: false, watch: false, only: new Set(['hub', 'input']),
    systems: { fs: fsConfig(root, 'files', 'none'), embedder: { url: undefined } },
    hubEnv: {
      FNLOOM_HOST: '127.0.0.1', FNLOOM_HTTPS: 'false', FNLOOM_LOG_FILES: 'false', FNLOOM_EXTENSIONS: '', FNLOOM_DEFAULT_MODEL: 'test-model',
      FNLOOM_UPDATES_URL: `${base}/updates/v1`, FNLOOM_UPDATES_KEYS: join(root, 'keys.json'), FNLOOM_UPDATE_DRAIN: '300000', FNLOOM_UPDATE_PROBATION: '3000', FNLOOM_HUB_LEASE: '6000',
    },
    hubCwd: root, timeout: 480_000, updates: { version: '0.0.0' },
    output: (component, line) => { appendFileSync(log, `${component} ${line}\n`); },
  });
  asking = setInterval(() => {
    void fetch(`${url}/healthz`, { signal: AbortSignal.timeout(5_000) }).then((response) => { if (!response.ok) misses.push(`${String(Date.now())} ${String(response.status)}`); }, (error: unknown) => { misses.push(`${String(Date.now())} ${error instanceof Error ? error.message : String(error)}`); });
  }, 200);
}, 600_000);

afterAll(async () => {
  clearInterval(asking);
  signedIn?.close();
  await stack.stop().catch(() => undefined);
  await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  // FNLOOM_KEEP_TEST_DATA=1 keeps the folder (and stack.log) to look at
  if (process.env['FNLOOM_KEEP_TEST_DATA'] !== '1') rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}, 120_000);

describe('a rolling update', { timeout: 600_000 }, () => {
  afterEach(async () => {
    if (misses.length > 0) console.info('handover: the port missed', misses.splice(0));
    await settleScenario();
  }, 360_000);

  it('moves a chat, a long run, scheduled jobs and a system to B with no stop', async () => {
    expect(instances().map((one) => one.version)).toEqual([A]);
    // a window on a chat whose agent waits 90 s on its fn call, and a long run of its own
    const window = await open();
    const session = await window.hub.call('createSession', { title: 'during the update' });
    const watch = new SessionWatch(window, session.id);
    await window.hub.call('send', { session: session.id, parts: [{ type: 'text', text: 'slow 90000' }], client: clientInfo() });
    const long = (await window.hub.call('invoke', { session: session.id, fn: SLOW, args: { ms: 75_000 }, client: clientInfo() }, { transport: 'http' })).run;
    await waitFor('both slow runs going on A', async () => (traces('slow.log').filter((one) => one.phase === 'start').length >= 2 ? true : undefined), { timeout: 60_000, every: 300 });
    const before = misses.length;
    await publish('0.0.2');
    const view = await install('0.0.2');
    const row = view.history[0];
    expect(row?.state, row?.outcome).toBe('done');
    expect(row?.outcome).toContain('without stopping');
    expect(view.version).toBe('0.0.2');
    expect(view.runtime?.version).toBe('0.0.2');
    // the port answered all along
    expect(misses.slice(before)).toEqual([]);
    // the window saw the agent's answer, which B wrote after A handed the run over
    const answer = await watch.next('message', (event) => event.message.role === 'assistant' && textOf(event.message).includes('Done.'), 120_000);
    expect(answer).toBeDefined();
    const steps = traces('model.log');
    expect(steps.filter((one) => one.step === 'answer').map((one) => one.version)).toEqual(['0.0.2']);
    // the slow call and the long run each ran once, on A
    const slow = traces('slow.log');
    expect(slow.filter((one) => one.phase === 'start').map((one) => one.version)).toEqual([A, A]);
    expect(slow.filter((one) => one.phase === 'end').map((one) => one.version)).toEqual([A, A]);
    await watch.next('run', (event) => event.run === long && runFinished(event.update), 60_000);
    // every job occurrence fired once; after the switch on B
    const jobs = traces('jobs.log');
    expect(new Set(jobs.map((one) => one.key)).size).toBe(jobs.length);
    expect(jobs.at(-1)?.version).toBe('0.0.2');
    // A stopped; the system is connected (to B: A is gone)
    expect(instances().map((one) => one.version)).toEqual(['0.0.2']);
    const input = await waitFor('input connected to B', async () => {
      const systems = await call<Array<{ name: string; status: string }>>('systems');
      return systems.find((one) => one.name === 'input' && one.status === 'connected');
    }, { timeout: 60_000, every: 1_000 });
    expect(input).toBeDefined();
    watch.stop();
    console.info('handover: B took over', { jobs: jobs.length, modelSteps: steps.map((one) => `${one.step}@${one.version}`) });
  });

  it('stays on B when the next version does not start', async () => {
    const before = misses.length;
    await publish('0.0.3', { fails: true });
    const view = await install('0.0.3');
    expect(view.history[0]?.state).toBe('failed');
    expect(view.history[0]?.outcome).toContain("still on 0.0.2");
    expect(view.version).toBe('0.0.2');
    expect(instances().map((one) => one.version)).toEqual(['0.0.2']);
    expect(misses.slice(before)).toEqual([]);
  });

  it('resumes an installer killed beside the new version, and finishes', async () => {
    await publish('0.0.4');
    const view = await install('0.0.4', async (id) => {
      await waitFor('the new version standing by', async () => (instances().length >= 2 ? true : undefined), { timeout: 120_000, every: 200 });
      const pid = stack.launcher?.installerPid(id);
      expect(pid).toBeDefined();
      if (pid !== undefined) process.kill(pid);
    });
    expect(view.history[0]?.state, view.history[0]?.outcome).toBe('done');
    expect(view.version).toBe('0.0.4');
    expect(instances().map((one) => one.version)).toEqual(['0.0.4']);
  });

  it('goes back to the old version when the new one dies while the old one drains', async () => {
    const window = await open();
    const session = await window.hub.call('createSession', { title: 'long run during a bad update' });
    const long: RunId = (await window.hub.call('invoke', { session: session.id, fn: SLOW, args: { ms: 120_000 }, client: clientInfo() }, { transport: 'http' })).run;
    await waitFor('the long run going on 0.0.4', async () => (traces('slow.log').some((one) => one.run === long && one.phase === 'start') ? true : undefined), { timeout: 60_000, every: 300 });
    await publish('0.0.5');
    const view = await install('0.0.5', async () => {
      const fresh = await waitFor('0.0.5 taking new connections', async () => instances().find((one) => one.version === '0.0.5' && one.role === 'active'), { timeout: 120_000, every: 200 });
      if (fresh.pid !== undefined) await kill(fresh.pid);
    });
    const row = view.history.find((one) => one.to === '0.0.5');
    expect(['rolled-back', 'failed']).toContain(row?.state);
    expect(row?.outcome).toContain('went back to 0.0.4');
    expect(view.version).toBe('0.0.4');
    expect(instances().map((one) => `${one.version} ${one.role}`)).toEqual(['0.0.4 active']);
    // the long run finished on 0.0.4, once
    // it runs 120 s from its start, wherever the update is by then
    await waitFor('the long run ending', async () => (traces('slow.log').some((one) => one.run === long && one.phase === 'end') ? true : undefined), { timeout: 180_000, every: 500 });
    expect(traces('slow.log').filter((one) => one.run === long && one.phase === 'start').map((one) => one.version)).toEqual(['0.0.4']);
  });

  it('takes over the old version\'s long run when the old version dies while it drains, and finishes', async () => {
    const window = await open();
    const session = await window.hub.call('createSession', { title: 'old version dies' });
    const long: RunId = (await window.hub.call('invoke', { session: session.id, fn: SLOW, args: { ms: 120_000 }, client: clientInfo() }, { transport: 'http' })).run;
    await waitFor('the long run going on 0.0.4', async () => (traces('slow.log').some((one) => one.run === long && one.phase === 'start') ? true : undefined), { timeout: 60_000, every: 300 });
    await publish('0.0.6');
    const view = await install('0.0.6', async () => {
      const old = await waitFor('0.0.4 draining', async () => instances().find((one) => one.version === '0.0.4' && one.role === 'draining'), { timeout: 120_000, every: 200 });
      if (old.pid !== undefined) await kill(old.pid);
    });
    expect(['done', 'done-with-problems']).toContain(view.history[0]?.state);
    expect(view.version).toBe('0.0.6');
    // the run the old version was running came back on the new one, which ran it to the end
    await waitFor('the long run ending on 0.0.6', async () => (traces('slow.log').some((one) => one.run === long && one.phase === 'end' && one.version === '0.0.6') ? true : undefined), { timeout: 120_000, every: 500 });
  });
});
