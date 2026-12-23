/**
 * A worker process's code (`startWorker`, `runWorker`) against a hub that is only a test: a local channel the test
 * serves itself (or a WebSocket server, for a remote worker), saying each hub message by hand. Covers what the hub
 * rarely says in the end-to-end tests (`workers.test.ts`): refusals, cancels, late and taken results, parking and
 * recycling, files outside the content folder, a busy worker, moving to another hub, draining past its time, the
 * health port, a launcher that went away, and a remote worker's key and a task that won't stop.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { ensureWorkerToken, workerChannel } from './paths.ts';
import { encodeFrame, FrameReader, WorkerMessage, type WorkerMessage as Said } from './protocol.ts';
import { registerTask } from './tasks.ts';
import { PARKED_EXIT, RECYCLE_EXIT, runWorker, startWorker, STUCK_EXIT, WorkerSettings, workersUrl, type WorkerHandle } from './worker-main.ts';

/** Tasks released by id (`test/cov-hold`), and whether a task ignores its cancel. */
const releases = new Map<string, () => void>();
const HoldInput = z.object({ id: z.string(), stubborn: z.boolean().optional() });
registerTask({
  name: 'test/cov-hold',
  run: async (input, blobs, signal, progress) => {
    const { id, stubborn } = HoldInput.parse(input);
    progress(1, 2, 'x'.repeat(300));
    await new Promise<void>((resolve, reject) => {
      releases.set(id, resolve);
      if (stubborn !== true) signal.addEventListener('abort', () => { reject(new Error('cancelled')); }, { once: true });
    });
    return { output: { id, inputs: blobs.map((blob) => new TextDecoder().decode(blob)) }, blobs: [{ bytes: new TextEncoder().encode(id), mime: 'text/plain' }] };
  },
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The port a server listens on. */
function portOf(address: string | AddressInfo | null): number {
  return address !== null && typeof address === 'object' ? address.port : 0;
}

/** Wait until `check` holds (polling every 10 ms, at most 3 s). */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !check(); i += 1) await new Promise((done) => setTimeout(done, 10));
  expect(check()).toBe(true);
}

/** A hub that is a test: it serves a local channel and records what workers say on it. */
async function fakeHub(channel: string) {
  const said: Said[] = [];
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    const reader = new FrameReader((frame) => { said.push(WorkerMessage.parse(frame.message)); });
    socket.on('data', (chunk: Buffer) => { reader.push(chunk); });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => { server.listen(channel, resolve); });
  const close = async (): Promise<void> => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => { server.close(resolve); });
  };
  cleanups.push(close);
  return {
    said, sockets, close,
    /** Say a hub message to the latest connection. */
    say: (message: unknown, blobs: Uint8Array[] = []) => { sockets.at(-1)?.write(Buffer.concat(encodeFrame(message, blobs))); },
    of: <T extends Said['type']>(type: T) => said.filter((one): one is Extract<Said, { type: T }> => one.type === type),
  };
}

/** A data folder with a worker token, its channel and a fake hub on it. */
async function local(settings: Partial<WorkerSettings> = {}) {
  const data = mkdtempSync(join(tmpdir(), 'fnloom-worker-main-'));
  ensureWorkerToken(data);
  const channel = workerChannel(data, 6_000 + Math.floor(Math.random() * 900));
  const hub = await fakeHub(channel);
  const exits: number[] = [];
  const logs: Array<{ event: string; data?: object }> = [];
  const worker: WorkerHandle = startWorker(WorkerSettings.parse({ FNLOOM_DATA: data, FNLOOM_WORKER_CHANNEL: channel, FNLOOM_WORKER_ID: 'w-1', FNLOOM_WORKER_LABELS: 'a, b,', ...settings }), {
    log: (event, logged) => { logs.push({ event, ...(logged === undefined ? {} : { data: logged }) }); },
    exit: (code) => { exits.push(code); },
  });
  cleanups.push(() => { worker.close(); });
  await until(() => hub.of('hello').length > 0);
  return { data, channel, hub, worker, exits, logs };
}

describe('a local worker', () => {
  it('says hello with its token and labels, joins on welcome, and refuses tasks it has not or files it may not read', async () => {
    const { hub, worker, logs } = await local();
    const [hello] = hub.of('hello');
    expect(hello).toMatchObject({ id: 'w-1', labels: ['a', 'b'], pools: ['cpu'], holding: [] });
    expect(hello?.token.length).toBeGreaterThanOrEqual(32);
    expect(worker.welcomed).toBe(false);
    hub.say({ type: 'welcome', name: 'local one', pools: ['cpu'] });
    await until(() => worker.welcomed);
    expect(worker.name).toBe('local one');
    expect(logs.map((one) => one.event)).toContain('joined');
    hub.say({ type: 'task', lease: 'l-none', task: 'test/not-a-task', input: {} });
    hub.say({ type: 'task', lease: 'l-file', task: 'hub/hash', input: {}, files: [{ at: 0, path: '/anywhere/file', size: 1 }] });
    await until(() => hub.of('fail').length === 2);
    expect(hub.of('fail')).toEqual(expect.arrayContaining([
      expect.objectContaining({ lease: 'l-none', retry: false, kind: 'NoTask' }),
      expect.objectContaining({ lease: 'l-file', retry: false, kind: 'BadInput', error: 'this worker reads no files' }),
    ]));
    expect([...worker.holding].sort()).toEqual(['l-file', 'l-none']);
    // the hub takes one and calls the other late: both are let go
    hub.say({ type: 'took', lease: 'l-none' });
    hub.say({ type: 'late', lease: 'l-file' });
    await until(() => worker.holding.length === 0);
    // a cancel for nothing it runs: it says how it is
    const before = hub.of('status').length;
    hub.say({ type: 'cancel', lease: 'nothing' });
    await until(() => hub.of('status').length > before);
    // a frame that is no hub message closes the connection; it comes back
    hub.say({ type: 'nonsense' });
    await until(() => hub.of('hello').length === 2);
  });

  it('reads files only inside its content folder, runs one task at a time with one slot, and passes on a cancel', async () => {
    const content = mkdtempSync(join(tmpdir(), 'fnloom-worker-content-'));
    writeFileSync(join(content, 'abc'), 'from a file');
    const { hub, worker } = await local({ FNLOOM_WORKER_CONTENT: content });
    expect(hub.of('hello')[0]).toMatchObject({ contentDir: content });
    hub.say({ type: 'welcome' });
    await until(() => worker.welcomed);
    hub.say({ type: 'task', lease: 'l-out', task: 'hub/hash', input: {}, files: [{ at: 0, path: join(content, '..', 'elsewhere'), size: 1 }] });
    hub.say({ type: 'task', lease: 'l-root', task: 'hub/hash', input: {}, files: [{ at: 0, path: content, size: 1 }] });
    await until(() => hub.of('fail').length === 2);
    expect(hub.of('fail').every((one) => one.kind === 'BadInput')).toBe(true);
    const id = randomUUID();
    hub.say({ type: 'task', lease: 'l-run', task: 'test/cov-hold', input: { id }, files: [{ at: 1, path: join(content, 'abc'), size: 11 }] }, [new TextEncoder().encode('a blob')]);
    await until(() => worker.running.includes('l-run'));
    // progress is sent, its note cut short
    await until(() => hub.of('progress').length > 0);
    expect(hub.of('progress')[0]?.note?.length).toBe(200);
    // busy: a second task is handed back to be tried elsewhere
    hub.say({ type: 'task', lease: 'l-busy', task: 'test/cov-hold', input: { id: 'other' } });
    await until(() => hub.of('fail').some((one) => one.lease === 'l-busy'));
    expect(hub.of('fail').find((one) => one.lease === 'l-busy')).toMatchObject({ retry: true, kind: 'WorkerBusy', error: 'the worker is busy' });
    releases.get(id)?.();
    await until(() => hub.of('result').length === 1);
    expect(hub.of('result')[0]).toMatchObject({ lease: 'l-run', output: { id, inputs: ['a blob', 'from a file'] }, mimes: ['text/plain'] });
    // a cancelled task fails without a retry
    const cancelled = randomUUID();
    hub.say({ type: 'task', lease: 'l-cancel', task: 'test/cov-hold', input: { id: cancelled } });
    await until(() => worker.running.includes('l-cancel'));
    hub.say({ type: 'cancel', lease: 'l-cancel' });
    await until(() => hub.of('fail').some((one) => one.lease === 'l-cancel'));
    expect(hub.of('fail').find((one) => one.lease === 'l-cancel')).toMatchObject({ retry: false, error: 'cancelled' });
  });

  it('parks when the pool is switched off, once it has nothing left to run', async () => {
    const { hub, worker, exits } = await local();
    hub.say({ type: 'welcome' });
    await until(() => worker.welcomed);
    hub.say({ type: 'park' });
    await until(() => exits.length > 0);
    expect(exits).toEqual([PARKED_EXIT]);
  });

  it('replaces itself after its share of tasks, once the hub took the answer', async () => {
    const { hub, worker, exits, logs } = await local({ FNLOOM_WORKER_RECYCLE: 1 });
    hub.say({ type: 'welcome' });
    await until(() => worker.welcomed);
    hub.say({ type: 'task', lease: 'l-1', task: 'hub/hash', input: {} }, [new Uint8Array([1, 2, 3])]);
    await until(() => hub.of('result').length === 1);
    expect(exits).toEqual([]);
    hub.say({ type: 'took', lease: 'l-1' });
    await until(() => exits.length > 0);
    expect(exits).toEqual([RECYCLE_EXIT]);
    expect(logs.find((one) => one.event === 'recycled')?.data).toEqual({ tasks: 1 });
  });

  it('sends what the hub had not taken again after a refusal and a reconnect, and says it drains', async () => {
    const { hub, worker, logs } = await local({ FNLOOM_WORKER_DRAIN: 0 });
    hub.say({ type: 'welcome' });
    await until(() => worker.welcomed);
    hub.say({ type: 'task', lease: 'l-held', task: 'hub/hash', input: {} }, [new Uint8Array([9])]);
    await until(() => hub.of('result').length === 1);
    hub.say({ type: 'refused', reason: 'not now' });
    await until(() => hub.of('hello').length === 2);
    expect(logs.find((one) => one.event === 'refused')?.data).toEqual({ reason: 'not now' });
    expect(hub.of('hello')[1]?.holding).toEqual(['l-held']);
    hub.say({ type: 'welcome' });
    await until(() => hub.of('result').length === 2);
    hub.say({ type: 'took', lease: 'l-held' });
    await worker.drain();
    expect(hub.of('draining')).toHaveLength(1);
  });

  it('gives back what it couldn\'t finish while draining', async () => {
    const { hub, worker } = await local({ FNLOOM_WORKER_DRAIN: 50 });
    hub.say({ type: 'welcome' });
    await until(() => worker.welcomed);
    hub.say({ type: 'task', lease: 'l-long', task: 'test/cov-hold', input: { id: randomUUID(), stubborn: true } });
    await until(() => worker.running.length === 1);
    await worker.drain();
    expect(hub.of('fail')).toEqual([expect.objectContaining({ lease: 'l-long', retry: true, kind: 'WorkerStopped' })]);
    // a task while draining is refused as stopping (nobody hears it now: the channel is closed)
  });

  it('moves to another hub when its launcher says so', async () => {
    const { hub, worker, data, logs } = await local();
    const other = workerChannel(data, 7_000 + Math.floor(Math.random() * 900));
    const next = await fakeHub(other);
    hub.say({ type: 'welcome' });
    await until(() => worker.welcomed);
    process.emit('message', { type: 'something else' }, undefined);
    process.emit('message', { type: 'fnloom.worker.hub', channel: other }, undefined);
    await until(() => next.of('hello').length === 1);
    expect(logs.find((one) => one.event === 'moving')?.data).toEqual({ to: other });
  });

  it('answers its health and readiness on the health port', async () => {
    const port = await new Promise<number>((resolve) => {
      const probe = createServer();
      probe.listen(0, () => { const free = portOf(probe.address()); probe.close(() => { resolve(free); }); });
    });
    const { hub, worker } = await local({ FNLOOM_WORKER_HEALTH_PORT: port });
    const status = async (path: string): Promise<number> => (await fetch(`http://127.0.0.1:${port}${path}`)).status;
    expect(await status('/healthz')).toBe(200);
    expect(await status('/readyz')).toBe(503);
    expect(await status('/other')).toBe(503);
    hub.say({ type: 'welcome' });
    await until(() => worker.welcomed);
    expect(await status('/readyz')).toBe(200);
  });

  it('ends when its launcher is gone', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { exits, logs } = await local({ FNLOOM_WORKER_PARENT: 2_147_000_000 });
    vi.advanceTimersByTime(2_000);
    expect(exits).toEqual([0]);
    expect(logs.find((one) => one.event === 'orphaned')?.data).toEqual({ parent: 2_147_000_000 });
  });

  it('waits for a data folder\'s token before it connects', async () => {
    const data = mkdtempSync(join(tmpdir(), 'fnloom-worker-notoken-'));
    const channel = workerChannel(data, 6_100);
    const hub = await fakeHub(channel);
    const worker = startWorker(WorkerSettings.parse({ FNLOOM_DATA: data, FNLOOM_WORKER_CHANNEL: channel }), { log: () => undefined, exit: () => undefined });
    cleanups.push(() => { worker.close(); });
    await new Promise((done) => setTimeout(done, 50));
    expect(hub.said).toEqual([]);
    ensureWorkerToken(data);
    await until(() => hub.of('hello').length === 1);
  });
});

describe('runWorker', () => {
  it('starts a worker from the environment and logs through the console', () => {
    const data = mkdtempSync(join(tmpdir(), 'fnloom-run-worker-'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const before = { term: process.listeners('SIGTERM'), int: process.listeners('SIGINT'), disconnect: process.listeners('disconnect') };
    const handle = runWorker({ FNLOOM_DATA: data, FNLOOM_WORKER_ID: 'from-env', FNLOOM_PORT: '6200' });
    try {
      expect(info).toHaveBeenCalledWith('worker.started', expect.objectContaining({ worker: 'from-env', remote: null }));
      expect(process.listeners('SIGTERM').length).toBe(before.term.length + 1);
    } finally {
      handle?.close();
      for (const listener of process.listeners('SIGTERM')) if (!before.term.includes(listener)) process.off('SIGTERM', listener);
      for (const listener of process.listeners('SIGINT')) if (!before.int.includes(listener)) process.off('SIGINT', listener);
      for (const listener of process.listeners('disconnect')) if (!before.disconnect.includes(listener)) process.off('disconnect', listener);
      info.mockRestore();
    }
  });
});

describe('a remote worker', () => {
  it('maps its hub to the workers WebSocket address', () => {
    expect(workersUrl('https://hub.example:4300/base/?x=1')).toBe('wss://hub.example:4300/base/workers');
    expect(workersUrl('http://hub.example')).toBe('ws://hub.example/workers');
  });

  /** A WebSocket hub that is a test. */
  async function wsHub() {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => { server.on('listening', resolve); });
    const said: Said[] = [];
    const sockets: WebSocket[] = [];
    server.on('connection', (ws) => {
      sockets.push(ws);
      ws.on('message', (raw: Buffer) => {
        new FrameReader((frame) => { said.push(WorkerMessage.parse(frame.message)); }).push(raw);
      });
      ws.send(Buffer.concat(encodeFrame({ type: 'challenge', nonce: randomUUID(), protocol: 2 })));
    });
    cleanups.push(() => new Promise<void>((resolve) => { for (const ws of sockets) ws.terminate(); server.close(() => { resolve(); }); }));
    const port = portOf(server.address());
    return {
      url: `http://127.0.0.1:${port}`, said, sockets,
      say: (message: unknown) => { sockets.at(-1)?.send(Buffer.concat(encodeFrame(message))); },
      of: <T extends Said['type']>(type: T) => said.filter((one): one is Extract<Said, { type: T }> => one.type === type),
    };
  }

  it('closes without a proof to give, and joins with its token, then its key, forgetting a key the hub no longer knows', async () => {
    const hub = await wsHub();
    const home = join(mkdtempSync(join(tmpdir(), 'fnloom-remote-home-')), 'home');
    mkdirSync(home);
    const logs: string[] = [];
    const none = startWorker(WorkerSettings.parse({ FNLOOM_WORKER_HUB: hub.url, FNLOOM_WORKER_HOME: home, FNLOOM_WORKER_ID: 'remote-0' }), { log: (event) => { logs.push(event); }, exit: () => undefined });
    cleanups.push(() => { none.close(); });
    await until(() => logs.includes('no-proof'));
    none.close();
    const exits: number[] = [];
    const worker = startWorker(WorkerSettings.parse({ FNLOOM_WORKER_HUB: hub.url, FNLOOM_WORKER_HOME: home, FNLOOM_WORKER_JOIN: 'a-join-token', FNLOOM_WORKER_ID: 'remote-1', FNLOOM_WORKER_CANCEL_GRACE: 100 }), {
      log: (event) => { logs.push(event); }, exit: (code) => { exits.push(code); },
    });
    cleanups.push(() => { worker.close(); });
    await until(() => hub.of('hello').length === 1);
    expect(hub.of('hello')[0]?.auth).toMatchObject({ kind: 'join', token: 'a-join-token' });
    expect(hub.of('hello')[0]?.token).toBe('');
    hub.say({ type: 'welcome', paired: true, name: 'remote one' });
    await until(() => worker.welcomed);
    // a task that won't stop when cancelled takes the worker with it
    hub.say({ type: 'task', lease: 'r-1', task: 'test/cov-hold', input: { id: randomUUID(), stubborn: true } });
    await until(() => worker.running.length === 1);
    hub.say({ type: 'cancel', lease: 'r-1' });
    await until(() => exits.length > 0);
    expect(exits).toEqual([STUCK_EXIT]);
    expect(logs).toContain('stuck');
    worker.close();
    // joined: the next worker on this home proves itself with its key
    const again = startWorker(WorkerSettings.parse({ FNLOOM_WORKER_HUB: hub.url, FNLOOM_WORKER_HOME: home, FNLOOM_WORKER_ID: 'remote-2' }), { log: (event) => { logs.push(event); }, exit: () => undefined });
    cleanups.push(() => { again.close(); });
    await until(() => hub.of('hello').length === 2);
    expect(hub.of('hello')[1]?.auth).toMatchObject({ kind: 'key' });
    // the hub removed the key: it is forgotten, and with no token there is nothing to prove next time
    hub.say({ type: 'refused', reason: 'unknown key' });
    await until(() => logs.includes('refused'));
    again.close();
    const last = startWorker(WorkerSettings.parse({ FNLOOM_WORKER_HUB: hub.url, FNLOOM_WORKER_HOME: home, FNLOOM_WORKER_ID: 'remote-3' }), { log: (event) => { logs.push(event); }, exit: () => undefined });
    cleanups.push(() => { last.close(); });
    await until(() => logs.filter((one) => one === 'no-proof').length === 2);
  });
});
