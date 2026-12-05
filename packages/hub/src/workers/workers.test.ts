/**
 * Workers end to end inside one process, with the real worker code (`startWorker`) on both transports: the local
 * channel, and a remote worker's WebSocket through the hub's `/workers` upgrade. Covers joining (one-time tokens and
 * keys, pool tokens, revoking), reconnects within and past the grace, a hub that stops while a worker runs its task
 * (the next hub takes it over, or takes the result the worker brought), slots, progress, path grants, dead letters,
 * pausing a pool, parking the local pool and draining a worker. Processes (the launcher, the permission model, a
 * killed launcher) are tested by `e2e/updates/workers.test.ts`.
 */
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryPubSub, memoryQueue, memoryStore } from '@ayepi/work';
import { ActorId, QualifiedName, RunId, SystemName, type WorkerRemotes } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { WebSocket } from 'ws';
import { memoryLog, testStore } from '../testing.ts';
import { UNPROVEN_PER_ADDRESS, WorkerBroker, type RemoteIdentity } from './broker.ts';
import { computeLine, gpuPool, poolMetrics } from './create.ts';
import { workersEnv } from './env.ts';
import { HubTasks, TaskFailed } from './hub-tasks.ts';
import { LeaseTokens } from './leases.ts';
import { ensureWorkerToken, workerChannel } from './paths.ts';
import { hubOptionsRemoteStore, readPoolTokenDir, RemoteWorkers, tokenHash, workersUpgrade, WORKERS_PATH, type RemoteStore } from './remote.ts';
import { registerTask, TASK_VERSION, TaskRefused, type WorkerTaskDef } from './tasks.ts';
import { PARKED_EXIT, startWorker, WorkerSettings, type WorkerHandle } from './worker-main.ts';

const BYTES = new TextEncoder().encode('<html><body><h1>Hello</h1><p>From a worker.</p></body></html>');
const CONVERT = { type: 'html', location: 'hub://resources/a.html', name: 'a.html', mime: 'text/html', maxRows: 100 };
const SECRET = 'a-lease-secret-every-hub-on-this-data-shares';
const ADMIN = ActorId.parse('act_admin');

/** How many times the slow test task ran, by its input's id. */
const ran = new Map<string, number>();
/** Release a slow task now (by its id). */
const release = new Map<string, () => void>();

/**
 * A task only these tests run: it waits until released (or `ms`), reports progress, and answers its id. Registered
 * in the same table the worker code reads, as a hub task is.
 */
const SlowInput = z.object({ id: z.string(), ms: z.number() });
const slowTask: WorkerTaskDef & { readonly name: 'test/slow' } = {
  name: 'test/slow',
  run: async (input, _blobs, signal, progress) => {
    const { id, ms } = SlowInput.parse(input);
    ran.set(id, (ran.get(id) ?? 0) + 1);
    progress(1, 3, 'started');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      release.set(id, () => { clearTimeout(timer); resolve(); });
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('cancelled')); }, { once: true });
    });
    progress(3, 3, 'done');
    return { output: { id, done: true }, blobs: [{ bytes: new TextEncoder().encode(id), mime: 'text/plain' }] };
  },
};
registerTask(slowTask);
const SLOW = 'test/slow';

/** Content in memory, by sha-256. */
function memoryContent() {
  const kept = new Map<string, Uint8Array>();
  return {
    kept,
    put: (bytes: Uint8Array) => {
      const hash = createHash('sha256').update(bytes).digest('hex');
      kept.set(hash, bytes);
      return Promise.resolve({ hash });
    },
    bytes: (hash: string) => {
      const found = kept.get(hash);
      return found === undefined ? Promise.reject(new Error(`no content ${hash}`)) : Promise.resolve(found);
    },
  };
}

/** A hub options table in memory (what `RemoteWorkers` keeps its tokens in). */
function memoryOptions() {
  const rows = new Map<string, WorkerRemotes>();
  const store: RemoteStore = {
    load: () => Promise.resolve(rows.get('remotes')),
    update: (change) => {
      const next = change(rows.get('remotes') ?? { tokens: [], workers: [], revokedPoolTokens: [] });
      if (next !== undefined) rows.set('remotes', next.value);
      return Promise.resolve(next !== undefined);
    },
  };
  return store;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One in-memory queue, store and pub/sub, shared by every hub given it. */
function ports() {
  return { queue: memoryQueue(), store: memoryStore(), pubsub: memoryPubSub(), dead: memoryQueue() };
}

/** A hub's tasks and broker: a local channel in a data folder of its own, and remote workers on a real socket. */
async function hub(options: {
  ports?: ReturnType<typeof ports>; content?: ReturnType<typeof memoryContent>; boot?: string; data?: string; channel?: string;
  tuning?: Partial<ReturnType<typeof workersEnv.parse>>; poolTokens?: Array<{ pool: string; hash: string }>; grace?: number; contentDir?: string;
  paused?: () => string[]; held?: boolean; startupWait?: number;
} = {}) {
  const { log, records } = memoryLog();
  const data = options.data ?? mkdtempSync(join(tmpdir(), 'fnloom-workers-'));
  const channel = options.channel ?? workerChannel(data, 4_900 + Math.floor(Math.random() * 60));
  const shared = options.ports ?? ports();
  const content = options.content ?? memoryContent();
  const leases = new LeaseTokens(Buffer.from(SECRET).toString('base64url'));
  const holder: { tasks?: HubTasks } = {};
  /** The auditable and metering events, in order. */
  const events: Array<{ readonly name: string } & Record<string, unknown>> = [];
  const remote: RemoteWorkers = new RemoteWorkers({ store: memoryOptions(), clock: Date.now, log, poolTokens: options.poolTokens ?? [], hubUrl: 'http://127.0.0.1', broker: (): WorkerBroker => broker });
  const broker: WorkerBroker = new WorkerBroker({
    log, clock: Date.now, token: ensureWorkerToken(data), version: TASK_VERSION, grace: options.grace ?? 300, kill: () => undefined,
    leases: () => leases, load: (hash) => content.bytes(hash), contentDir: options.contentDir, remote, reconnectGrace: options.tuning?.FNLOOM_WORKER_RECONNECT_GRACE ?? 2_000, startupWait: options.startupWait ?? 0,
    onOrphan: (item, result) => holder.tasks?.keepOrphan(item, result) ?? Promise.resolve(false),
    events: { joined: (event) => { events.push({ name: 'joined', ...event }); }, left: (event) => { events.push({ name: 'left', ...event }); }, refused: (event) => { events.push({ name: 'refused', ...event }); } },
  });
  await broker.listen(channel);
  const tuning = { ...workersEnv.parse(), FNLOOM_WORKER_MIN_BYTES: 0, FNLOOM_WORKER_INLINE_AFTER: 1_000, FNLOOM_WORKER_TASK_TIMEOUT: 8_000, ...options.tuning };
  const tasks = new HubTasks({
    ports: { queue: shared.queue, store: shared.store, pubsub: shared.pubsub }, content, broker, settings: { ...tuning, poll: 20 }, enabled: () => true,
    paused: (pool) => options.paused?.().includes(pool) ?? false, log, boot: options.boot ?? 'boot-a', dead: shared.dead,
    events: { poisoned: (event) => { events.push({ name: 'poisoned', ...event }); }, task: (event) => { events.push({ name: 'task', ...event }); } },
    ...(options.contentDir === undefined ? {} : { contentPath: (hash: string) => join(options.contentDir ?? '', hash) }),
  });
  holder.tasks = tasks;
  if (options.held === true) tasks.hold();
  tasks.start();
  const upgrade = workersUpgrade({ broker: () => broker, on: () => true, heartbeat: 5_000, maxPayload: 64 * 1024 * 1024 });
  const server: Server = createServer((_req, res) => { res.writeHead(404).end(); });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://hub').pathname === WORKERS_PATH) upgrade.upgrade(req, socket, head); else socket.destroy();
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`;
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await broker.close();
    await tasks.stop();
    for (const client of upgrade.sockets.clients) client.terminate();
    await new Promise<void>((resolve) => { upgrade.sockets.close(() => { resolve(); }); });
    await new Promise<void>((resolve) => { server.close(() => { resolve(); }); server.closeAllConnections(); });
  };
  cleanups.push(stop);
  return { tasks, broker, remote, channel, data, url, records, upgrade, stop, content, events };
}

/** A real worker, in this process, on the given settings. */
function worker(env: Record<string, string>): { handle: WorkerHandle; exits: number[] } {
  const exits: number[] = [];
  const handle = startWorker(WorkerSettings.parse(env), { log: () => undefined, exit: (code) => { exits.push(code); handle.close(); } });
  cleanups.push(() => { handle.close(); });
  return { handle, exits };
}

/** A local worker for a hub. */
function localWorker(at: { data: string; channel: string }, more: Record<string, string> = {}) {
  return worker({ FNLOOM_DATA: at.data, FNLOOM_WORKER_CHANNEL: at.channel, FNLOOM_WORKER_ID: `local-${randomUUID().slice(0, 6)}`, ...more });
}

/** A remote worker for a hub, with a home of its own (its key). */
function remoteWorker(url: string, more: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'fnloom-worker-home-'));
  return { ...worker({ FNLOOM_WORKER_HUB: url, FNLOOM_WORKER_HOME: home, FNLOOM_WORKER_ID: `remote-${randomUUID().slice(0, 6)}`, ...more }), home };
}

describe('remote workers', () => {
  it('join with a one-time token, keep a key, and prove themselves with it from then on; the spent token lets no one else in', async () => {
    const h = await hub();
    const made = await h.remote.add({ name: 'Desk GPU' }, ADMIN);
    expect(made.command).toContain(`--join ${made.token}`);
    const first = remoteWorker(h.url, { FNLOOM_WORKER_JOIN: made.token });
    await expect.poll(() => first.handle.welcomed).toBe(true);
    expect(first.handle.name).toBe('Desk GPU');
    expect((await h.tasks.run('hub/convert', CONVERT, { bytes: [BYTES], priority: 'interactive' })).ranOn).toBe('worker');
    // it comes back on its key alone (the token is spent)
    first.handle.close();
    const again = worker({ FNLOOM_WORKER_HUB: h.url, FNLOOM_WORKER_HOME: first.home, FNLOOM_WORKER_ID: 'desk' });
    await expect.poll(() => again.handle.welcomed).toBe(true);
    const views = await h.remote.views(new Set(h.broker.identities()));
    expect(views.workers).toEqual([expect.objectContaining({ name: 'Desk GPU', connected: true })]);
    expect(views.tokens).toEqual([expect.objectContaining({ name: 'Desk GPU' })]);
    expect(views.tokens[0]?.usedAt).toBeGreaterThan(0);
    // another machine with the spent token is refused
    const thief = remoteWorker(h.url, { FNLOOM_WORKER_JOIN: made.token });
    await expect.poll(() => h.records.some((entry) => entry.msg === 'workers.refused')).toBe(true);
    expect(thief.handle.welcomed).toBe(false);
    // audited: joined (twice, the second time on its key) and refused
    expect(h.events.filter((event) => event.name === 'joined').map((event) => event['identity'])).toEqual([expect.stringMatching(/^key:/), expect.stringMatching(/^key:/)]);
    expect(h.events.some((event) => event.name === 'refused' && event['placement'] === 'remote')).toBe(true);
    // removing it closes its connection and its key is let in no more
    const joined = views.workers[0];
    if (joined === undefined) throw new Error('no worker joined');
    await h.remote.remove(joined.id, ADMIN);
    await expect.poll(() => again.handle.welcomed).toBe(false);
    expect(h.broker.views().filter((one) => one.placement === 'remote')).toEqual([]);
  });

  it('join a pool with a reusable token (as a cluster\'s pods do); revoking it lets them all go', async () => {
    const poolToken = 'a-pool-token-for-the-cpu-pool-0123456789';
    const h = await hub({ poolTokens: [{ pool: 'cpu', hash: tokenHash(poolToken) }] });
    const made = await h.remote.add({ name: 'Build boxes', reusable: true }, ADMIN);
    const pods = [remoteWorker(h.url, { FNLOOM_WORKER_JOIN: poolToken }), remoteWorker(h.url, { FNLOOM_WORKER_JOIN: made.token }), remoteWorker(h.url, { FNLOOM_WORKER_JOIN: made.token })];
    await expect.poll(() => pods.every((pod) => pod.handle.welcomed)).toBe(true);
    expect(h.broker.slots('cpu').total).toBe(3);
    await h.remote.revoke(made.view.id, ADMIN);
    await expect.poll(() => h.broker.slots('cpu').total).toBe(1);
    // a wrong token is refused
    const wrong = remoteWorker(h.url, { FNLOOM_WORKER_JOIN: 'not-a-token-this-hub-knows-0123456789' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(wrong.handle.welcomed).toBe(false);
  });

  it('serve only the pool they joined for, running several tasks at once with slots', async () => {
    const h = await hub();
    const gpu = await h.remote.add({ name: 'GPU box', pool: 'gpu', reusable: true }, ADMIN);
    const box = remoteWorker(h.url, { FNLOOM_WORKER_JOIN: gpu.token, FNLOOM_WORKER_POOL: 'gpu', FNLOOM_WORKER_SLOTS: '2' });
    await expect.poll(() => box.handle.welcomed).toBe(true);
    expect(h.broker.slots('gpu')).toEqual({ total: 2, used: 0 });
    // cpu work isn't the gpu box's: with no cpu worker, the hub does it
    expect((await h.tasks.run('hub/convert', CONVERT, { bytes: [BYTES] })).ranOn).toBe('hub');
    const ids = [randomUUID(), randomUUID()];
    const both = ids.map((id) => h.tasks.run(SLOW, { id, ms: 10_000 }, { bytes: [BYTES], pool: 'gpu' }));
    await expect.poll(() => box.handle.running.length).toBe(2);
    for (const id of ids) release.get(id)?.();
    expect((await Promise.all(both)).map((done) => done.ranOn)).toEqual(['worker', 'worker']);
  });
});

describe('workers through drops and restarts', () => {
  it('carry on when a remote worker drops and comes back within the grace: its result is taken, the task ran once', async () => {
    const h = await hub({ tuning: { FNLOOM_WORKER_RECONNECT_GRACE: 5_000 } });
    const made = await h.remote.add({ name: 'Laptop', reusable: true }, ADMIN);
    const laptop = remoteWorker(h.url, { FNLOOM_WORKER_JOIN: made.token });
    await expect.poll(() => laptop.handle.welcomed).toBe(true);
    const id = randomUUID();
    const done = h.tasks.run(SLOW, { id, ms: 10_000 }, { bytes: [BYTES] });
    await expect.poll(() => laptop.handle.running.length).toBe(1);
    // the network drops: the hub's end of the socket goes
    for (const client of h.upgrade.sockets.clients) client.terminate();
    await expect.poll(() => laptop.handle.welcomed).toBe(false);
    await expect.poll(() => laptop.handle.welcomed, { timeout: 5_000 }).toBe(true);
    release.get(id)?.();
    const result = await done;
    expect(result.ranOn).toBe('worker');
    expect(result.output).toEqual({ id, done: true });
    expect(ran.get(id)).toBe(1);
    // carried on: as the same lease (it came back within the grace), or taken over by the retry (the drop was seen late)
    expect(h.records.some((entry) => entry.msg === 'workers.resumed' || entry.msg === 'workers.task.adopted')).toBe(true);
  });

  it('try the task again elsewhere when the worker stays away past the grace, and refuse its late result', async () => {
    const h = await hub({ tuning: { FNLOOM_WORKER_RECONNECT_GRACE: 300 } });
    const made = await h.remote.add({ name: 'Flaky', reusable: true }, ADMIN);
    const flaky = remoteWorker(h.url, { FNLOOM_WORKER_JOIN: made.token });
    await expect.poll(() => flaky.handle.welcomed).toBe(true);
    const id = randomUUID();
    const done = h.tasks.run(SLOW, { id, ms: 10_000 }, { bytes: [BYTES] });
    await expect.poll(() => flaky.handle.running.length).toBe(1);
    // it goes and doesn't come back in time; a local worker takes the task over
    flaky.handle.close();
    const steady = localWorker(h);
    await expect.poll(() => steady.handle.running.length, { timeout: 5_000 }).toBe(1);
    release.get(id)?.();
    expect((await done).ranOn).toBe('worker');
    expect(ran.get(id)).toBe(2);
  });

  it('let a stopping hub\'s worker keep running its task: the next hub takes it over when it leases it, so it runs once', async () => {
    const shared = ports();
    const content = memoryContent();
    const data = mkdtempSync(join(tmpdir(), 'fnloom-workers-'));
    const channel = workerChannel(data, 4_960 + Math.floor(Math.random() * 10));
    const first = await hub({ ports: shared, content, data, channel, boot: 'boot-a' });
    const w = localWorker(first);
    await expect.poll(() => first.broker.views().length).toBe(1);
    const id = randomUUID();
    const { hash } = await content.put(new TextEncoder().encode(id));
    // the caller waits on a second hub that leases nothing itself
    const asking = await hub({ ports: shared, content, boot: 'boot-c', held: true });
    const done = asking.tasks.run(SLOW, { id, ms: 10_000 }, { hashes: [hash], size: 10, key: `slow:${id}` });
    await expect.poll(() => w.handle.running.length).toBe(1);
    // the first hub stops (an update's handover); the worker keeps going and reaches the next hub on the same channel
    await first.stop();
    const next = await hub({ ports: shared, content, data, channel, boot: 'boot-b', startupWait: 4_000 });
    await expect.poll(() => w.handle.welcomed, { timeout: 5_000 }).toBe(true);
    release.get(id)?.();
    const result = await done;
    expect(result.output).toEqual({ id, done: true });
    expect(ran.get(id)).toBe(1);
    expect((await next.tasks.view()).resumed).toBe(1);
  });

  it('keep a result a worker brings before the next hub leases its item, and hand it over then', async () => {
    const shared = ports();
    const content = memoryContent();
    const data = mkdtempSync(join(tmpdir(), 'fnloom-workers-'));
    const channel = workerChannel(data, 4_970 + Math.floor(Math.random() * 10));
    const first = await hub({ ports: shared, content, data, channel, boot: 'boot-a' });
    const w = localWorker(first);
    await expect.poll(() => first.broker.views().length).toBe(1);
    const id = randomUUID();
    const { hash } = await content.put(new TextEncoder().encode(id));
    const asking = await hub({ ports: shared, content, boot: 'boot-c', held: true });
    const done = asking.tasks.run(SLOW, { id, ms: 10_000 }, { hashes: [hash], size: 10, key: `slow:${id}` });
    await expect.poll(() => w.handle.running.length).toBe(1);
    await first.stop();
    // it finishes while no hub is there; the next hub comes up holding (leasing nothing) and gets the result first
    release.get(id)?.();
    await expect.poll(() => w.handle.holding.length).toBe(1);
    const next = await hub({ ports: shared, content, data, channel, boot: 'boot-b', held: true, startupWait: 4_000 });
    await expect.poll(() => w.handle.holding.length, { timeout: 5_000 }).toBe(0);
    expect(next.records.some((entry) => entry.msg === 'workers.result.kept')).toBe(true);
    next.tasks.resume();
    const result = await done;
    expect(result.output).toEqual({ id, done: true });
    expect(ran.get(id)).toBe(1);
  });

  it('drain on request: the task it runs finishes and is handed in, then it closes', async () => {
    const h = await hub();
    const w = localWorker(h);
    await expect.poll(() => h.broker.views().length).toBe(1);
    const id = randomUUID();
    const done = h.tasks.run(SLOW, { id, ms: 400 }, { bytes: [BYTES] });
    await expect.poll(() => w.handle.running.length).toBe(1);
    const drained = w.handle.drain();
    await expect.poll(() => h.broker.views()[0]?.state).toBe('draining');
    expect((await done).ranOn).toBe('worker');
    await drained;
    await expect.poll(() => h.broker.views().length).toBe(0);
  });

  it('give a person\'s task to the hub when the only worker is stuck past the wait (a slow worker)', async () => {
    const h = await hub({ tuning: { FNLOOM_WORKER_INLINE_AFTER: 300 } });
    const w = localWorker(h);
    await expect.poll(() => h.broker.views().length).toBe(1);
    const id = randomUUID();
    void h.tasks.run(SLOW, { id, ms: 5_000 }, { bytes: [BYTES] }).catch(() => undefined);
    await expect.poll(() => w.handle.running.length).toBe(1);
    const started = Date.now();
    expect((await h.tasks.run('hub/convert', CONVERT, { bytes: [BYTES], priority: 'interactive' })).ranOn).toBe('hub');
    expect(Date.now() - started).toBeLessThan(3_000);
    release.get(id)?.();
  });
});

describe('worker tasks, more', () => {
  it('pass a worker\'s progress on to the caller', async () => {
    const h = await hub();
    localWorker(h);
    await expect.poll(() => h.broker.views().length).toBe(1);
    const seen: string[] = [];
    const id = randomUUID();
    const done = h.tasks.run(SLOW, { id, ms: 300 }, { bytes: [BYTES], onProgress: (progress) => { seen.push(`${progress.done}/${progress.total ?? '?'} ${progress.note ?? ''}`); } });
    expect((await done).ranOn).toBe('worker');
    expect(seen).toContain('1/3 started');
    // metered: where it ran and what it took
    const metered = h.events.find((event) => event.name === 'task');
    expect(metered).toMatchObject({ task: 'test/slow', ranOn: 'worker', placement: 'local', bytesIn: BYTES.length });
    expect(metered?.['cpuMs']).toBeTypeOf('number');
    expect(metered?.['wallMs']).toBeGreaterThanOrEqual(250);
  });

  it('hand a local worker that may read the content folder the file\'s path, not its bytes', async () => {
    const contentDir = mkdtempSync(join(tmpdir(), 'fnloom-content-'));
    const content = memoryContent();
    const { hash } = await content.put(BYTES);
    writeFileSync(join(contentDir, hash), BYTES);
    // the hub reads no bytes for the worker: it hands it the path
    let loaded = 0;
    const counted = { ...content, bytes: (one: string) => { loaded += 1; return content.bytes(one); } };
    const h = await hub({ contentDir, content: counted });
    localWorker(h, { FNLOOM_WORKER_CONTENT: contentDir });
    await expect.poll(() => h.broker.views().length).toBe(1);
    const done = await h.tasks.run('hub/convert', CONVERT, { hashes: [hash], size: BYTES.length });
    expect(done.ranOn).toBe('worker');
    expect(new TextDecoder().decode(done.blobs[0]?.bytes)).toContain('From a worker.');
    expect(loaded).toBe(0);
  });

  it('refuse a local worker a path that leads out of the content folder through a link inside it', async () => {
    const contentDir = mkdtempSync(join(tmpdir(), 'fnloom-content-'));
    const outside = mkdtempSync(join(tmpdir(), 'fnloom-outside-'));
    writeFileSync(join(outside, 'secret.html'), BYTES);
    symlinkSync(outside, join(contentDir, 'link'), 'junction');
    const h = await hub({ contentDir });
    localWorker(h, { FNLOOM_WORKER_CONTENT: contentDir });
    await expect.poll(() => h.broker.views().length).toBe(1);
    const failed: unknown = await h.tasks.run('hub/convert', CONVERT, { hashes: ['link/secret.html'], size: BYTES.length }).catch((error: unknown) => error);
    expect(failed instanceof Error ? failed.message : String(failed)).toMatch(/outside the content folder/);
  });

  it('keep tasks that failed for good as dead letters an admin can try again or drop', async () => {
    const h = await hub();
    const content = h.content;
    const { hash } = await content.put(BYTES);
    // a worker that dies on every task: poison after two
    const ends = () => localWorker(h);
    const one = ends();
    await expect.poll(() => h.broker.views().length).toBe(1);
    const id = randomUUID();
    const failing = h.tasks.run(SLOW, { id, ms: 10_000 }, { hashes: [hash], size: BYTES.length, key: `slow:${id}`, label: 'big.xlsx' }).catch((error: unknown) => error);
    await expect.poll(() => one.handle.running.length).toBe(1);
    one.handle.close();
    const two = ends();
    await expect.poll(() => two.handle.running.length, { timeout: 5_000 }).toBe(1);
    two.handle.close();
    expect(await failing).toMatchObject({ kind: 'Poison' });
    expect(h.events.filter((event) => event.name === 'poisoned').map((event) => event['task'])).toEqual(['test/slow']);
    const dead = await h.tasks.deadLetters();
    expect(dead).toEqual([expect.objectContaining({ task: 'test/slow', kind: 'Poison', label: 'big.xlsx', retryable: true })]);
    // tried again: it runs, and its result is kept for whoever asks
    const three = ends();
    await expect.poll(() => h.broker.views().length).toBe(1);
    expect(await h.tasks.retryDead(dead[0]?.id ?? '')).toBe(true);
    await expect.poll(() => three.handle.running.length, { timeout: 5_000 }).toBe(1);
    release.get(id)?.();
    expect(await h.tasks.deadLetters()).toEqual([]);
    await expect.poll(async () => (await h.tasks.run(SLOW, { id, ms: 1 }, { hashes: [hash], size: BYTES.length, key: `slow:${id}` })).ranOn, { timeout: 5_000 }).toBe('kept');
  });

  it('refuse to try again a dead letter whose input was only in its hub\'s memory, and drop it', async () => {
    const h = await hub();
    const one = localWorker(h);
    await expect.poll(() => h.broker.views().length).toBe(1);
    const id = randomUUID();
    const failing = h.tasks.run(SLOW, { id, ms: 10_000 }, { bytes: [BYTES] }).catch((error: unknown) => error);
    await expect.poll(() => one.handle.running.length).toBe(1);
    one.handle.close();
    const two = localWorker(h);
    await expect.poll(() => two.handle.running.length, { timeout: 5_000 }).toBe(1);
    two.handle.close();
    expect(await failing).toBeInstanceOf(TaskFailed);
    const [dead] = await h.tasks.deadLetters();
    expect(dead?.retryable).toBe(false);
    await expect(h.tasks.retryDead(dead?.id ?? '')).rejects.toMatchObject({ kind: 'Gone' });
    expect(await h.tasks.dropDead(dead?.id ?? '')).toBe(true);
    expect(await h.tasks.deadLetters()).toEqual([]);
  });

  it('hold a paused pool\'s background tasks where they are, run a person\'s in the hub, and let them go when it runs again', async () => {
    let paused: string[] = [];
    const h = await hub({ paused: () => paused });
    const w = localWorker(h);
    await expect.poll(() => h.broker.views().length).toBe(1);
    paused = ['cpu'];
    await h.tasks.pause('cpu', true);
    const background = h.tasks.run('hub/convert', CONVERT, { bytes: [BYTES], priority: 'background' });
    expect((await h.tasks.run('hub/convert', CONVERT, { bytes: [BYTES], priority: 'interactive' })).ranOn).toBe('hub');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await h.tasks.depth('cpu')).queued).toBe(1);
    paused = [];
    await h.tasks.pause('cpu', false);
    expect((await background).ranOn).toBe('worker');
    expect(w.handle.welcomed).toBe(true);
  });

  it('park the local workers when the pool is switched off: each ends once it has finished what it runs', async () => {
    const h = await hub();
    const w = localWorker(h);
    await expect.poll(() => h.broker.views().length).toBe(1);
    const id = randomUUID();
    const done = h.tasks.run(SLOW, { id, ms: 300 }, { bytes: [BYTES] });
    await expect.poll(() => w.handle.running.length).toBe(1);
    expect(h.broker.park()).toBe(1);
    expect((await done).ranOn).toBe('worker');
    await expect.poll(() => w.exits).toEqual([PARKED_EXIT]);
  });

  it('hash big bytes and cut big texts on a worker, as the hub would', async () => {
    const h = await hub();
    localWorker(h);
    await expect.poll(() => h.broker.views().length).toBe(1);
    const bytes = new Uint8Array(100_000).fill(7);
    const hashed = await h.tasks.direct('hub/hash', {}, [bytes]);
    expect(hashed.ranOn).toBe('worker');
    expect(hashed.output).toEqual({ hash: createHash('sha256').update(bytes).digest('hex'), size: 100_000 });
    const text = `# One\n\n${'Words about one. '.repeat(200)}\n\n# Two\n\n${'Words about two. '.repeat(200)}`;
    const stat = { uri: 'fs://notes/notes.md', name: 'notes.md', type: 'file', size: text.length, version: 'v1', mime: 'text/markdown', format: 'markdown' };
    const cut = await h.tasks.run('hub/section', { sectioner: 'hub/headings', minChars: 200, maxChars: 4_000, stat }, { bytes: [new TextEncoder().encode(text)] });
    expect(cut.ranOn).toBe('worker');
    expect(z.object({ sections: z.array(z.object({ title: z.string() })) }).parse(cut.output).sections.map((section) => section.title)).toEqual(['One', 'Two']);
  });
});

describe('the pools\' depth for an autoscaler', () => {
  it('reads as Prometheus gauges per pool and per model', () => {
    const text = poolMetrics([{ name: 'cpu', queued: 3, oldestWaitMs: 2_500, inFlight: 1, workers: 2, slots: 2, used: 1, paused: false }], { 'qwen3:32b': 4 }, { 'qwen3:32b': 1 });
    expect(text).toContain('fnloom_llm_in_flight{model="qwen3:32b",model_label="qwen3_32b"} 1');
    expect(text).toContain('fnloom_worker_queue_depth{pool="cpu"} 3');
    expect(text).toContain('fnloom_worker_oldest_wait_seconds{pool="cpu"} 2.5');
    expect(text).toContain('fnloom_workers_connected{pool="cpu"} 2');
    expect(text).toContain('fnloom_llm_queue_depth{model="qwen3:32b",model_label="qwen3_32b"} 4');
  });

  it('take pool tokens from a folder of one file per pool (a mounted Secret), passing over what isn’t one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fnloom-pool-tokens-'));
    writeFileSync(join(dir, 'cpu'), 'a-cpu-pool-token-long-enough-0123456789\n');
    writeFileSync(join(dir, 'gpu'), 'short');
    writeFileSync(join(dir, 'Not A Pool'), 'a-token-long-enough-but-badly-named-0123');
    expect(readPoolTokenDir(dir)).toEqual([{ pool: 'cpu', hash: tokenHash('a-cpu-pool-token-long-enough-0123456789') }]);
    expect(readPoolTokenDir(join(dir, 'missing'))).toEqual([]);
  });
});

describe('compute in the spend ledger', () => {
  const run = { id: RunId.parse('run_compute1'), actor: ActorId.parse('act_alice'), fn: QualifiedName.parse('hub/test'), system: SystemName.parse('hub'), session: undefined };
  it('is off until the admin prices it', () => {
    expect(computeLine({ task: 'hub/convert', pool: 'cpu', wallMs: 4_000, cpuMs: 3_600 }, undefined)).toBeUndefined();
    expect(computeLine({ task: 'hub/convert', pool: 'cpu', wallMs: 4_000, cpuMs: 3_600 }, { gpuHour: 2 })).toBeUndefined();
  });

  it('prices a CPU pool’s task by its CPU time and a GPU pool’s by its running time, charged to the run’s person', () => {
    expect(computeLine({ task: 'hub/convert', pool: 'cpu', wallMs: 4_000, cpuMs: 3_600_000, run: run.id }, { cpuHour: 0.05 }, run)).toMatchObject({
      cost: 0.05, tokens: 0, actor: 'act_alice', purpose: 'compute', computeMs: 3_600_000, model: 'compute:cpu', run: run.id, fn: 'hub/test',
    });
    expect(computeLine({ task: 'test/render', pool: 'gpu-render', wallMs: 1_800_000, cpuMs: 10 }, { cpuHour: 0.05, gpuHour: 2 })).toMatchObject({
      cost: 1, actor: 'act_hub', computeMs: 1_800_000, model: 'compute:gpu-render',
    });
    expect(gpuPool('gpu')).toBe(true);
    expect(gpuPool('gpuish')).toBe(false);
  });
});

describe('lease tokens', () => {
  it('name their item, and only a hub with the same secret reads them', () => {
    const tokens = new LeaseTokens(Buffer.from(SECRET).toString('base64url'));
    const lease = tokens.mint('item-42');
    expect(tokens.item(lease)).toBe('item-42');
    expect(tokens.item(tokens.mint('item-42'))).toBe('item-42');
    expect(tokens.mint('item-42')).not.toBe(lease);
    expect(new LeaseTokens(Buffer.from('another-secret-for-other-data').toString('base64url')).item(lease)).toBeUndefined();
    expect(tokens.item(`${lease.slice(0, -2)}xx`)).toBeUndefined();
  });
});

describe('the local channel through a handover', () => {
  it('is taken by the new hub once the old one lets it go, and the workers move to it', async () => {
    const data = mkdtempSync(join(tmpdir(), 'fnloom-workers-'));
    const channel = workerChannel(data, 4_975 + Math.floor(Math.random() * 4));
    const old = await hub({ data, channel, boot: 'boot-old' });
    const w = localWorker(old);
    await expect.poll(() => old.broker.views().length).toBe(1);
    // the new hub starts beside it (a standby): the channel is busy, so it waits instead of giving up
    const { log } = memoryLog();
    const next = new WorkerBroker({ log, clock: Date.now, token: ensureWorkerToken(data), version: TASK_VERSION, grace: 300 });
    const stop = new AbortController();
    cleanups.push(async () => { stop.abort(); await next.close(); });
    let waited = false;
    const taken = next.listenWhenFree(channel, { every: 100, signal: stop.signal, waiting: () => { waited = true; } });
    await expect.poll(() => waited).toBe(true);
    expect(next.listening).toBe(false);
    // the switch: the old hub exits, the new one takes the channel, and the worker reconnects to it
    await old.stop();
    expect(await taken).toBe(true);
    await expect.poll(() => next.views().length, { timeout: 5_000 }).toBe(1);
    expect(w.handle.welcomed).toBe(true);
  });
});

/** Why a check refused a worker, or '' when it let it in. */
function refusal(answer: RemoteIdentity | { readonly refused: string }): string {
  return 'refused' in answer ? answer.refused : '';
}

/** A worker's key pair, as `worker-main` makes one: Ed25519, its public half as SPKI DER in base64. */
function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return { key, sign: (nonce: string) => sign(null, Buffer.from(nonce), privateKey).toString('base64') };
}

describe('remote workers\' proofs', () => {
  const keeper = (clock: () => number = Date.now, poolTokens: Array<{ pool: string; hash: string }> = []) =>
    new RemoteWorkers({ store: memoryOptions(), clock, log: memoryLog().log, poolTokens, hubUrl: 'http://127.0.0.1' });

  it('take a one-time join only signed with the key it sends: the token and the key, both sent in the clear, are no credential', async () => {
    const remote = keeper();
    const made = await remote.add({ name: 'Desk' }, ADMIN);
    const desk = keyPair();
    expect(refusal(await remote.check({ kind: 'join', token: made.token, key: desk.key }, 'n1', { id: 'desk' }))).toMatch(/not signed/);
    expect(await remote.check({ kind: 'join', token: made.token, key: desk.key, signature: desk.sign('n2') }, 'n2', { id: 'desk' })).toMatchObject({ paired: true });
    // someone who saw that join frame replays the token and key: unsigned, or signed by another key, it is refused
    const thief = keyPair();
    expect(refusal(await remote.check({ kind: 'join', token: made.token, key: desk.key }, 'n3', { id: 'thief' }))).toMatch(/not signed/);
    expect(refusal(await remote.check({ kind: 'join', token: made.token, key: desk.key, signature: thief.sign('n4') }, 'n4', { id: 'thief' }))).toMatch(/not signed/);
    // the same machine joining again (it didn't keep that it had) signs, and is let in
    expect(await remote.check({ kind: 'join', token: made.token, key: desk.key, signature: desk.sign('n5') }, 'n5', { id: 'desk' })).toMatchObject({ paired: true });
  });

  it('let a one-time token be joined with for 24 hours unless the admin says otherwise; a reusable one never expires', async () => {
    let now = Date.UTC(2026, 11, 5);
    const remote = keeper(() => now);
    const once = await remote.add({ name: 'Desk' }, ADMIN);
    const week = await remote.add({ name: 'Lab', expiresInHours: 24 * 7 }, ADMIN);
    const pods = await remote.add({ name: 'Pods', reusable: true }, ADMIN);
    expect(once.view.expiresAt).toBe(now + 24 * 3_600_000);
    expect(pods.view.expiresAt).toBeUndefined();
    now += 25 * 3_600_000;
    const desk = keyPair();
    expect(refusal(await remote.check({ kind: 'join', token: once.token, key: desk.key, signature: desk.sign('n') }, 'n', { id: 'desk' }))).toMatch(/expired/);
    expect(await remote.check({ kind: 'join', token: week.token, key: desk.key, signature: desk.sign('n') }, 'n', { id: 'desk' })).toMatchObject({ paired: true });
    expect(await remote.check({ kind: 'pool', token: pods.token }, 'n', { id: 'pod' })).toMatchObject({ identity: `token:${pods.view.id}` });
  });

  it('refuse a pool token from the settings once an admin revokes it on the Workers page, until the setting holds a new one', async () => {
    const token = 'a-pool-token-for-the-gpu-pool-0123456789';
    let tokens = [{ pool: 'gpu', hash: tokenHash(token) }];
    const remote = new RemoteWorkers({ store: memoryOptions(), clock: Date.now, log: memoryLog().log, poolTokens: () => tokens, hubUrl: 'http://127.0.0.1' });
    expect(await remote.check({ kind: 'pool', token }, 'n', { id: 'pod' })).toMatchObject({ identity: 'pool:gpu' });
    const shown = (await remote.views(new Set())).tokens[0];
    expect(shown).toMatchObject({ fromSettings: true });
    if (shown === undefined) throw new Error('no pool token shown');
    expect(await remote.revoke(shown.id, ADMIN)).toBe(true);
    expect(refusal(await remote.check({ kind: 'pool', token }, 'n', { id: 'pod' }))).toMatch(/revoked/);
    expect((await remote.views(new Set())).tokens[0]?.revokedAt).toBeGreaterThan(0);
    // a new token in the setting lets machines in again
    const fresh = 'a-new-pool-token-for-the-gpu-pool-987654';
    tokens = [{ pool: 'gpu', hash: tokenHash(fresh) }];
    expect(await remote.check({ kind: 'pool', token: fresh }, 'n', { id: 'pod' })).toMatchObject({ identity: 'pool:gpu' });
  });

  it('lose no change when two hubs on one database change the record at once: every token kept, a one-time token spent once', async () => {
    const store = await testStore();
    const hubs = [0, 1].map(() => new RemoteWorkers({ store: hubOptionsRemoteStore(store), clock: Date.now, log: memoryLog().log, poolTokens: [], hubUrl: 'http://127.0.0.1' }));
    const [a, b] = hubs;
    if (a === undefined || b === undefined) throw new Error('no hubs');
    const made = await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 === 0 ? a : b).add({ name: `Box ${i}` }, ADMIN)));
    expect((await a.views(new Set())).tokens.map((one) => one.name).sort()).toEqual(made.map((one) => one.view.name).sort());
    // the same one-time token joined from two machines at once, through two hubs: one gets in
    const first = made[0];
    if (first === undefined) throw new Error('no token');
    const [x, y] = [keyPair(), keyPair()];
    const answers = await Promise.all([
      a.check({ kind: 'join', token: first.token, key: x.key, signature: x.sign('n') }, 'n', { id: 'x' }),
      b.check({ kind: 'join', token: first.token, key: y.key, signature: y.sign('n') }, 'n', { id: 'y' }),
    ]);
    expect(answers.filter((answer) => 'identity' in answer)).toHaveLength(1);
    expect(answers.map(refusal).filter((why) => why !== '')).toEqual(['this join token was used already']);
    expect((await a.views(new Set())).workers).toHaveLength(1);
    // a revoke beside a join is kept too
    const second = made[1];
    if (second === undefined) throw new Error('no token');
    const z1 = keyPair();
    await Promise.all([a.revoke(second.view.id, ADMIN), b.check({ kind: 'join', token: made[2]?.token ?? '', key: z1.key, signature: z1.sign('n') }, 'n', { id: 'z' })]);
    const views = await b.views(new Set());
    expect(views.tokens.find((one) => one.id === second.view.id)?.revokedAt).toBeGreaterThan(0);
    expect(views.workers).toHaveLength(2);
  });
});

describe('sockets that haven\'t proved themselves', () => {
  it('are capped per address: past the cap a new one is closed at once, with no challenge', async () => {
    const h = await hub();
    const url = `${h.url.replace('http', 'ws')}${WORKERS_PATH}`;
    const opened = Array.from({ length: UNPROVEN_PER_ADDRESS + 3 }, () => {
      const socket = new WebSocket(url);
      const seen = { challenged: false, closed: false };
      socket.on('message', () => { seen.challenged = true; });
      socket.on('close', () => { seen.closed = true; });
      cleanups.push(() => { socket.terminate(); });
      return seen;
    });
    await expect.poll(() => opened.filter((one) => one.challenged || one.closed).length).toBe(opened.length);
    expect(opened.filter((one) => one.challenged)).toHaveLength(UNPROVEN_PER_ADDRESS);
    expect(opened.filter((one) => one.closed && !one.challenged)).toHaveLength(3);
    expect(h.records.some((entry) => entry.msg === 'workers.unproven.closed')).toBe(true);
  });
});

/** A task only these tests run that the worker refuses for good. */
const refuseTask: WorkerTaskDef & { readonly name: 'test/refuse' } = {
  name: 'test/refuse',
  run: async () => { await new Promise((resolve) => setTimeout(resolve, 200)); throw new TaskRefused('this one is never done', 'Unfit'); },
};
registerTask(refuseTask);

describe('compute charged for remote work', () => {
  it('takes a remote worker\'s running time from the hub\'s clock, and its CPU time never below it', async () => {
    const h = await hub();
    const made = await h.remote.add({ name: 'Box', reusable: true }, ADMIN);
    const box = remoteWorker(h.url, { FNLOOM_WORKER_JOIN: made.token });
    await expect.poll(() => box.handle.welcomed).toBe(true);
    const id = randomUUID();
    // the slow task waits on a timer: the worker's own CPU time for it is next to nothing
    expect((await h.tasks.run(SLOW, { id, ms: 400 }, { bytes: [BYTES] })).ranOn).toBe('worker');
    const charged = h.events.find((event) => event.name === 'task' && event['task'] === SLOW);
    expect(charged).toMatchObject({ placement: 'remote', ranOn: 'worker' });
    expect(Number(charged?.['wallMs'])).toBeGreaterThanOrEqual(350);
    expect(Number(charged?.['cpuMs'])).toBeGreaterThanOrEqual(Number(charged?.['wallMs']));
  });

  it('charges an attempt that failed for what it took on the worker', async () => {
    const h = await hub();
    const made = await h.remote.add({ name: 'Box', reusable: true }, ADMIN);
    const box = remoteWorker(h.url, { FNLOOM_WORKER_JOIN: made.token });
    await expect.poll(() => box.handle.welcomed).toBe(true);
    await h.tasks.run('test/refuse', {}, { bytes: [BYTES] }).catch(() => undefined);
    const charged = h.events.filter((event) => event.name === 'task' && event['task'] === 'test/refuse');
    expect(charged).toEqual([expect.objectContaining({ failed: true, ranOn: 'worker', placement: 'remote' })]);
    expect(Number(charged[0]?.['wallMs'])).toBeGreaterThanOrEqual(150);
  });
});

describe('a result for an item that ended', () => {
  it('is refused, not kept: only an item still waiting takes a worker\'s late result', async () => {
    const shared = ports();
    const ended: string[] = [];
    const set = shared.store.set.bind(shared.store);
    shared.store.set = (key, value, ttl) => {
      if (key.startsWith('fnloom:worker:ended:')) ended.push(key.slice('fnloom:worker:ended:'.length));
      return set(key, value, ttl);
    };
    const h = await hub({ ports: shared });
    const w = localWorker(h);
    await expect.poll(() => h.broker.views().length).toBe(1);
    await h.tasks.run(SLOW, { id: randomUUID(), ms: 10 }, { bytes: [BYTES] });
    await expect.poll(() => ended.length).toBe(1);
    const item = ended[0] ?? '';
    expect(await h.tasks.keepOrphan(item, { output: { late: true }, blobs: [], worker: 'w' })).toBe(false);
    expect(await shared.store.get(`fnloom:worker:orphan:${item}`)).toBeUndefined();
    // an item still waiting takes it
    expect(await h.tasks.keepOrphan('still-waiting', { output: { early: true }, blobs: [], worker: 'w' })).toBe(true);
    expect(w.handle.welcomed).toBe(true);
  });
});
