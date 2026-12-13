/**
 * The workers module as the hub builds it (`workersModule`), on a fake hub: its view, the admin's switch (written to
 * the launcher's pool file, pausing and resuming pools), the autoscaler's depth and metrics routes behind their token,
 * hashing big content, a cancelled run taking its tasks with it, compute charged to the ledger, and starting and
 * stopping. The pieces under it (broker, tasks) are tested on their own in `workers.test.ts` and `hub-tasks.test.ts`.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, InstanceName, QualifiedName, RunId, SystemName, type LedgerEntry, type Run } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { fake } from '../api/testing/rig.ts';
import { parseHubSettings } from '../boot/env.ts';
import type { HubServices, ModuleBuild } from '../boot/index.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { DEPTH_PATH, METRICS_PATH, workersModule, writePoolFile } from './create.ts';
import { WORKERS_PATH } from './remote.ts';
import type { workersEnv } from './env.ts';
import { ensureWorkerToken, poolFile, workerChannel } from './paths.ts';
import { startWorker, WorkerSettings } from './worker-main.ts';

const ADMIN = ActorId.parse('act_admin');
const METRICS_TOKEN = 'a-metrics-token-long-enough-0123456789abcdef';

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** What is told when a run settles, and what it is told. */
type SettledListener = Parameters<HubServices['execution']['runs']['onSettled']>[0];
type Settled = Parameters<SettledListener>[1];

/** An installed system as the supervisor lists it. */
type Installed = Awaited<ReturnType<HubServices['link']['supervisor']['list']>>[number];

/** A response that records what was written to it. */
function response() {
  const seen: { status?: number; headers?: Record<string, string>; body?: string } = {};
  const res = {
    writeHead(status: number, headers?: Record<string, string>) { seen.status = status; if (headers !== undefined) seen.headers = headers; return res; },
    end(body?: string) { if (body !== undefined) seen.body = body; return res; },
  };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the two methods the route calls
  return { res: res as unknown as ServerResponse, seen };
}

/** A request with an optional bearer token. */
function request(url: string, token?: string): IncomingMessage {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the two fields the route reads
  return { url, headers: token === undefined ? {} : { authorization: `Bearer ${token}` } } as unknown as IncomingMessage;
}

/** The workers module on a fake hub, its tunables changed by `tuning`. */
async function module(tuning: Partial<ReturnType<typeof workersEnv.parse>> = {}, options: { runs?: Map<string, Run>; tokensDir?: string; failing?: boolean } = {}) {
  const broken = (): Promise<never> => Promise.reject(new Error('down'));
  const data = mkdtempSync(join(tmpdir(), 'fnloom-workers-module-'));
  const base = parseHubSettings();
  const settings = {
    ...base,
    hubEnv: { ...base.hubEnv, FNLOOM_DATA: data, FNLOOM_FILES_DIR: join(data, 'files'), FNLOOM_PORT: 5_000 + Math.floor(Math.random() * 500) },
    resourcesEnv: { ...base.resourcesEnv, FNLOOM_CONTENT_AT: 'database' },
    workersEnv: {
      ...base.workersEnv, FNLOOM_WORKERS_LOCAL: 0, FNLOOM_WORKER_MIN_BYTES: 0, FNLOOM_WORKER_INLINE_AFTER: 0, FNLOOM_WORKERS_METRICS_TOKEN: METRICS_TOKEN,
      ...(options.tokensDir === undefined ? {} : { FNLOOM_WORKER_POOL_TOKENS_DIR: options.tokensDir }), ...tuning,
    },
    executionEnv: { ...base.executionEnv, FNLOOM_QUEUE_POLL: 20 },
  };
  const { log, records } = memoryLog();
  const store = await testStore();
  const bus = new RecordingBus();
  const content = new Map<string, Uint8Array>();
  const ledger: Array<Omit<LedgerEntry, 'id' | 'at'>> = [];
  const settled: SettledListener[] = [];
  const cancelled: string[] = [];
  const progressed: Array<Record<string, unknown>> = [];
  let hasher: ((bytes: Uint8Array) => Promise<string | undefined>) | undefined;
  const runs = options.runs ?? new Map<string, Run>();
  const hub = fake<HubServices>('hub', {
    settings, log, store, bus, clock: () => Date.now(),
    api: fake<HubServices['api']>('api', {
      content: fake<HubServices['api']['content']>('content', {
        put: (bytes) => {
          const hash = createHash('sha256').update(bytes).digest('hex');
          content.set(hash, bytes);
          return Promise.resolve({ hash, size: bytes.length, mime: 'application/octet-stream' });
        },
        open: (hash) => {
          const bytes = content.get(hash);
          return Promise.resolve(bytes === undefined ? undefined : { stream: new Blob([Buffer.from(bytes)]).stream(), size: bytes.length, mime: 'application/octet-stream' });
        },
        useHasher: (hash) => { hasher = hash; },
      }),
    }),
    execution: fake<HubServices['execution']>('execution', {
      runs: fake<HubServices['execution']['runs']>('runs', {
        get: (id) => Promise.resolve(runs.get(id)),
        progress: (id, report) => { progressed.push({ run: id, ...report }); return Promise.resolve(); },
        onSettled: (listener) => { settled.push(listener); return () => { settled.splice(settled.indexOf(listener), 1); }; },
      }),
      ledger: fake<HubServices['execution']['ledger']>('ledger', { record: (line) => { if (options.failing === true) return broken(); ledger.push(line); return Promise.resolve(); } }),
      pools: fake<HubServices['execution']['pools']>('pools', {
        queueDepth: () => (options.failing === true ? broken() : Promise.resolve({ 'acme/model one': 3 })), inFlight: () => (options.failing === true ? broken() : Promise.resolve({ 'acme/model one': 1 })),
      }),
    }),
    link: fake<HubServices['link']>('link', {
      supervisor: fake<HubServices['link']['supervisor']>('supervisor', {
        list: () => (options.failing === true ? broken() : Promise.resolve([
          fake<Installed>('web-1', { name: SystemName.parse('web'), replicaOf: InstanceName.parse('main') }), fake<Installed>('web-2', { name: SystemName.parse('web'), replicaOf: InstanceName.parse('main') }),
          fake<Installed>('docs', { name: SystemName.parse('docs'), replicaOf: undefined }),
        ])),
      }),
    }),
  });
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the module reads only `hub` (and the job queue, absent)
  const built = workersModule({ hub } as unknown as Parameters<typeof workersModule>[0]) as ModuleBuild<HubServices['workers']> & { hooks: { work: { up: () => Promise<void>; pre: () => Promise<void>; post: () => Promise<void> } } };
  const work = built.hooks.work;
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await work.pre();
    await work.post();
    await store.close();
  };
  stops.push(stop);
  await work.up();
  return { services: built.services, data, port: settings.hubEnv.FNLOOM_PORT, progressed, put: (bytes: Uint8Array) => hub.api.content.put(bytes, 'text/html'), bus, ledger, settled, cancelled, records, hasher: () => hasher, stop, store };
}

describe('the workers module', () => {
  it('shows the switch, the pools at zero, the replicas per instance and the remote side', async () => {
    const { services } = await module();
    const view = await services.view();
    expect(view.value).toEqual({ enabled: true });
    expect(view.mode).toBe('auto');
    expect(view.local).toBe(0);
    expect(view.workers).toEqual([]);
    expect(view.pools).toEqual([{ name: 'cpu', queued: 0, oldestWaitMs: 0, inFlight: 0, workers: 0, slots: 0, used: 0, paused: false }]);
    expect(view.replicas).toEqual([{ system: 'web', instance: 'main', count: 2 }]);
    expect(view.remote.on).toBe(true);
    expect(view.dead).toEqual([]);
  });

  it('reports no workers and nothing local when FNLOOM_WORKERS is off, and hashes nothing on a worker', async () => {
    const { services, data } = await module({ FNLOOM_WORKERS: 'off', FNLOOM_WORKER_HASH_MIN: 0 });
    const view = await services.view();
    expect(view.local).toBe(0);
    expect(view.remote.on).toBe(false);
    expect(await services.hash(new Uint8Array(10))).toBeUndefined();
    // the launcher reads the pool as off
    expect(JSON.parse(readFileSync(poolFile(data), 'utf8'))).toMatchObject({ enabled: false });
  });

  it('writes the switch where the launcher reads it, and pauses and resumes pools as the admin says', async () => {
    const { services, data, records } = await module();
    expect(JSON.parse(readFileSync(poolFile(data), 'utf8'))).toMatchObject({ enabled: true });
    const off = await services.set({ enabled: false }, ADMIN);
    expect(off.value).toEqual({ enabled: false });
    expect(off.setBy).toBe(ADMIN);
    expect(JSON.parse(readFileSync(poolFile(data), 'utf8'))).toMatchObject({ enabled: false });
    const paused = await services.pause('gpu', true, ADMIN);
    expect(paused.value.paused).toEqual(['gpu']);
    expect(paused.pools.find((pool) => pool.name === 'gpu')).toMatchObject({ paused: true });
    const resumed = await services.pause('gpu', false, ADMIN);
    expect(resumed.value.paused).toEqual([]);
    expect(records.filter((record) => record.msg === 'workers.set')).toHaveLength(3);
  });

  it('holds and resumes intake', async () => {
    const { services } = await module();
    expect(services.intake.held()).toBe(false);
    services.intake.hold();
    expect(services.intake.held()).toBe(true);
    services.intake.resume();
    expect(services.intake.held()).toBe(false);
  });

  it('answers dead letters it doesn\'t have', async () => {
    const { services } = await module();
    expect((await services.retry('missing')).dead).toEqual([]);
    expect((await services.drop('missing')).dead).toEqual([]);
  });

  it('hashes content past the size on a worker (the hub when none answers), and leaves small content to the store', async () => {
    const { services, hasher } = await module({ FNLOOM_WORKER_HASH_MIN: 8 });
    const bytes = new TextEncoder().encode('big enough to hash');
    expect(await services.hash(new Uint8Array(4))).toBeUndefined();
    expect(await hasher()?.(bytes)).toBe(createHash('sha256').update(bytes).digest('hex'));
    // switched off: the store hashes it itself
    await services.set({ enabled: false }, ADMIN);
    expect(await services.hash(bytes)).toBeUndefined();
  });

  it('serves the depth and metrics routes only with the token', async () => {
    const { services } = await module();
    const { route } = services;
    expect(await route.serve(request('/other'), response().res, '/other')).toBe(false);
    const refused = response();
    expect(await route.serve(request(DEPTH_PATH), refused.res, DEPTH_PATH)).toBe(true);
    expect(refused.seen.status).toBe(401);
    const wrong = response();
    await route.serve(request(DEPTH_PATH, 'short'), wrong.res, DEPTH_PATH);
    expect(wrong.seen.status).toBe(401);
    const depth = response();
    await route.serve(request(`${DEPTH_PATH}?pool=cpu`, METRICS_TOKEN), depth.res, DEPTH_PATH);
    expect(depth.seen.status).toBe(200);
    expect(JSON.parse(depth.seen.body ?? '')).toEqual({ pool: 'cpu', queued: 0, oldestWaitMs: 0, inFlight: 0, workers: 0 });
    const unknown = response();
    await route.serve(request(`${DEPTH_PATH}?pool=gpu-big`, METRICS_TOKEN), unknown.res, DEPTH_PATH);
    expect(JSON.parse(unknown.seen.body ?? '')).toMatchObject({ pool: 'gpu-big', queued: 0 });
    const metrics = response();
    await route.serve(request(METRICS_PATH, METRICS_TOKEN), metrics.res, METRICS_PATH);
    expect(metrics.seen.status).toBe(200);
    expect(metrics.seen.body).toContain('fnloom_worker_queue_depth{pool="cpu"} 0');
    expect(metrics.seen.body).toContain('fnloom_llm_queue_depth{model="acme/model one",model_label="acme_model_one"} 3');
    expect(metrics.seen.body).toContain('fnloom_llm_in_flight{model="acme/model one",model_label="acme_model_one"} 1');
  });

  it('answers 404 on the routes when no metrics token is set', async () => {
    const { services } = await module({ FNLOOM_WORKERS_METRICS_TOKEN: undefined });
    const seen = response();
    expect(await services.route.serve(request(METRICS_PATH, METRICS_TOKEN), seen.res, METRICS_PATH)).toBe(true);
    expect(seen.seen.status).toBe(404);
  });

  it('lists pools named by pool token files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fnloom-pool-tokens-'));
    writeFileSync(join(dir, 'gpu'), 'a-pool-token-long-enough-for-a-gpu-pool-0123');
    const { services } = await module({}, { tokensDir: dir });
    expect((await services.view()).pools.map((pool) => pool.name)).toEqual(['cpu', 'gpu']);
  });

  it('cancels a run\'s tasks when the run is cancelled, and leaves a finished run\'s alone', async () => {
    const { settled, records } = await module();
    expect(settled).toHaveLength(1);
    // nothing queued for either: no cancel is logged
    settled[0]?.(fake<Run>('run', { id: RunId.parse('run_cancelled'), status: 'cancelled' }), fake<Settled>('settled'));
    settled[0]?.(fake<Run>('run', { id: RunId.parse('run_done'), status: 'done' }), fake<Settled>('settled'));
    await new Promise((done) => setTimeout(done, 20));
    expect(records.filter((record) => record.msg === 'workers.run-cancelled')).toEqual([]);
    expect(records.filter((record) => record.msg === 'workers.cancel.failed')).toEqual([]);
  });

  it('charges a finished task\'s compute to its run\'s person once the admin priced it', async () => {
    const run = fake<Run>('run', { id: RunId.parse('run_priced'), actor: ADMIN, fn: QualifiedName.parse('acme/convert'), system: SystemName.parse('acme') });
    const { services, ledger, bus } = await module({}, { runs: new Map([['run_priced', run]]) });
    await services.set({ enabled: true, compute: { cpuHour: 360 } }, ADMIN);
    const done = await services.tasks.run('hub/hash', {}, { bytes: [new TextEncoder().encode('charge me')], priority: 'interactive', tags: ['run:run_priced'] });
    expect(done.ranOn).toBe('hub');
    for (let i = 0; i < 50 && ledger.length === 0; i += 1) await new Promise((wait) => setTimeout(wait, 10));
    expect(bus.of('worker.task')).toEqual([expect.objectContaining({ task: 'hub/hash', run: 'run_priced' })]);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ purpose: 'compute', actor: ADMIN, run: 'run_priced', model: 'compute:cpu' });
    expect(ledger[0]?.cost).toBeCloseTo((ledger[0]?.computeMs ?? -1) / 10_000);
  });

  it('lets a local worker join and run tasks, passing their progress to the run, and says who joined, left or was refused', async () => {
    const run = fake<Run>('run', { id: RunId.parse('run_on_worker'), actor: ADMIN, fn: QualifiedName.parse('acme/convert'), system: SystemName.parse('acme') });
    const { services, bus, data, port, progressed, put } = await module({ FNLOOM_WORKER_INLINE_AFTER: 5_000 }, { runs: new Map([['run_on_worker', run]]) });
    const channel = workerChannel(data, port);
    const worker = startWorker(WorkerSettings.parse({ FNLOOM_DATA: data, FNLOOM_WORKER_CHANNEL: channel, FNLOOM_WORKER_ID: 'module-1' }), { log: () => undefined, exit: () => undefined });
    stops.push(() => { worker.close(); return Promise.resolve(); });
    for (let i = 0; i < 300 && !worker.welcomed; i += 1) await new Promise((wait) => setTimeout(wait, 10));
    expect(worker.welcomed).toBe(true);
    expect(bus.of('worker.joined')).toEqual([expect.objectContaining({ id: 'module-1' })]);
    const view = await services.view();
    expect(view.workers.map((one) => one.id)).toEqual(['module-1']);
    expect(view.pools[0]).toMatchObject({ name: 'cpu', workers: 1, slots: 1 });
    const html = new TextEncoder().encode('<html><body><h1>Hi</h1><p>On a worker.</p></body></html>');
    const { hash } = await put(html);
    const done = await services.tasks.run('hub/convert', { type: 'html', location: 'hub://resources/a.html', name: 'a.html', mime: 'text/html', maxRows: 10 }, { hashes: [hash], size: html.length, tags: ['run:run_on_worker'] });
    expect(done.ranOn).toBe('worker');
    expect(new TextDecoder().decode(done.blobs[0]?.bytes)).toContain('On a worker.');
    expect(progressed.some((one) => one['run'] === 'run_on_worker')).toBe(true);
    // a worker with another data folder's token is refused
    const other = mkdtempSync(join(tmpdir(), 'fnloom-other-data-'));
    ensureWorkerToken(other);
    const stranger = startWorker(WorkerSettings.parse({ FNLOOM_DATA: other, FNLOOM_WORKER_CHANNEL: channel, FNLOOM_WORKER_ID: 'stranger' }), { log: () => undefined, exit: () => undefined });
    stops.push(() => { stranger.close(); return Promise.resolve(); });
    for (let i = 0; i < 300 && bus.of('worker.refused').length === 0; i += 1) await new Promise((wait) => setTimeout(wait, 10));
    expect(bus.of('worker.refused').length).toBeGreaterThan(0);
    stranger.close();
    worker.close();
    for (let i = 0; i < 300 && bus.of('worker.left').length === 0; i += 1) await new Promise((wait) => setTimeout(wait, 10));
    expect(bus.of('worker.left')).toEqual([expect.objectContaining({ id: 'module-1' })]);
  });

  it('carries on when what it reads from the rest of the hub fails', async () => {
    const run = fake<Run>('run', { id: RunId.parse('run_broken'), actor: ADMIN, fn: QualifiedName.parse('acme/convert'), system: SystemName.parse('acme') });
    const { services, records } = await module({}, { failing: true, runs: new Map([['run_broken', run]]) });
    expect((await services.view()).replicas).toEqual([]);
    const metrics = response();
    await services.route.serve(request(METRICS_PATH, METRICS_TOKEN), metrics.res, METRICS_PATH);
    expect(metrics.seen.status).toBe(200);
    expect(metrics.seen.body).not.toContain('fnloom_llm_queue_depth{');
    await services.set({ enabled: true, compute: { cpuHour: 100 } }, ADMIN);
    await services.tasks.run('hub/hash', {}, { bytes: [new TextEncoder().encode('charge me')], priority: 'interactive', tags: ['run:run_broken'] });
    for (let i = 0; i < 50 && !records.some((record) => record.msg === 'workers.compute.failed'); i += 1) await new Promise((wait) => setTimeout(wait, 10));
    expect(records.some((record) => record.msg === 'workers.compute.failed')).toBe(true);
  });

  it('turns remote workers\' sockets away when they are off, and keeps their tokens', async () => {
    const { services } = await module({ FNLOOM_WORKERS_REMOTE: 'off' });
    const ended: string[] = [];
    const socket = { end: (text: string) => { ended.push(text); } };
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the one method the upgrade calls when it refuses
    services.upgrades[WORKERS_PATH]?.upgrade(request(WORKERS_PATH), socket as unknown as Duplex, Buffer.alloc(0));
    expect(ended[0]).toContain('404 Not Found');
    const made = await services.remote.add({ name: 'Desk', pool: 'cpu', labels: [], reusable: false }, ADMIN);
    expect(made.view.createdAt).toBeGreaterThan(0);
    expect(await services.remote.revoke(made.view.id, ADMIN)).toBe(true);
  });

  it('logs a pool file it can\'t write and carries on', async () => {
    const { services, data, records } = await module();
    // pool.json replaced by a folder that isn't empty: the next write's rename fails
    const file = poolFile(data);
    rmSync(file);
    mkdirSync(file);
    writeFileSync(join(file, 'inside'), 'x');
    await services.set({ enabled: false }, ADMIN);
    expect(records.some((record) => record.msg === 'workers.pool-file.failed')).toBe(true);
  });

  it('writes the pool file atomically with when it was written', () => {
    const data = mkdtempSync(join(tmpdir(), 'fnloom-pool-file-'));
    writePoolFile(data, { enabled: true, contentDir: '/content' });
    expect(JSON.parse(readFileSync(poolFile(data), 'utf8'))).toMatchObject({ enabled: true, contentDir: '/content' });
    expect(JSON.parse(readFileSync(poolFile(data), 'utf8'))).toHaveProperty('at');
  });
});
