/**
 * Worker tasks end to end inside one process: the hub's tasks (`HubTasks`) on an in-memory queue, its broker on a real
 * local channel, and workers that speak the protocol over it (each one a fake whose behaviour a test picks: answer,
 * go away, stall, answer late). Every hand-off a worker process makes is here; the processes themselves are tested by
 * `e2e/updates/workers.test.ts`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryLog } from '../testing.ts';
import { memoryPubSub, memoryQueue, memoryStore } from '@ayepi/work';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkerBroker } from './broker.ts';
import { workersEnv } from './env.ts';
import { HubTasks, TaskFailed } from './hub-tasks.ts';
import { workerChannel } from './paths.ts';
import { FrameReader, HubMessage, WORKER_PROTOCOL, writeFrame, type WorkerSays } from './protocol.ts';
import { HUB_TASKS, TASK_VERSION } from './tasks.ts';
import { zip } from '../link/package/zip.ts';

const TOKEN = 'a-token-long-enough-to-be-a-worker-token-0123456789';
const BYTES = new TextEncoder().encode('<html><body><h1>Hello</h1><p>From a worker.</p></body></html>');
const CONVERT = { type: 'html', location: 'hub://resources/a.html', name: 'a.html', mime: 'text/html', maxRows: 100 };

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

/** What a fake worker does with a task. */
type Behaviour = (task: Extract<HubMessage, { type: 'task' }>, blobs: Uint8Array[], socket: Socket) => void | Promise<void>;

/** Run the task for real and answer with its result. */
const answer: Behaviour = async (task, blobs, socket) => {
  const def = HUB_TASKS.get(task.task);
  if (def === undefined) throw new Error(`no task ${task.task}`);
  const made = await def.run(task.input, blobs, new AbortController().signal, () => undefined);
  await writeFrame(socket, { type: 'result', lease: task.lease, output: made.output, mimes: made.blobs.map((blob) => blob.mime) } satisfies WorkerSays, made.blobs.map((blob) => blob.bytes));
};

/** A fake worker on a channel: it says hello and hands each task to `behaviour`. */
async function fakeWorker(channel: string, id: string, behaviour: Behaviour, pid = 90_000 + Math.floor(Math.random() * 1000)): Promise<{ socket: Socket; tasks: string[]; cancels: string[]; late: string[] }> {
  const socket = connect(channel);
  const seen: { socket: Socket; tasks: string[]; cancels: string[]; late: string[] } = { socket, tasks: [], cancels: [], late: [] };
  await new Promise<void>((resolve, reject) => {
    const reader = new FrameReader((frame) => {
      const message = HubMessage.parse(frame.message);
      if (message.type === 'welcome') resolve();
      if (message.type === 'refused') reject(new Error(message.reason));
      if (message.type === 'task') { seen.tasks.push(message.lease); void behaviour(message, frame.blobs, socket); }
      if (message.type === 'cancel') seen.cancels.push(message.lease);
      if (message.type === 'late') seen.late.push(message.lease);
    });
    socket.on('data', (chunk: Buffer) => { reader.push(chunk); });
    socket.on('error', reject);
    socket.on('connect', () => {
      void writeFrame(socket, { type: 'hello', token: TOKEN, id, protocol: WORKER_PROTOCOL, version: TASK_VERSION, pid, tasks: [...HUB_TASKS.keys()], memoryMb: 50, done: 0, failed: 0 } satisfies WorkerSays);
    });
  });
  return seen;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A hub's tasks with a broker listening on a fresh channel. */
async function rig(options: { enabled?: () => boolean; broker?: boolean; boot?: string; ports?: ReturnType<typeof ports>; content?: ReturnType<typeof memoryContent>; tuning?: Partial<ReturnType<typeof workersEnv.parse>>; kill?: (pid: number) => void; grace?: number } = {}) {
  const { log, records } = memoryLog();
  const channel = workerChannel(join(tmpdir(), `fnloom-tasks-${randomUUID()}`), 4_700 + Math.floor(Math.random() * 200));
  const killed: number[] = [];
  const broker = options.broker === false ? undefined : new WorkerBroker({
    log, clock: Date.now, token: TOKEN, version: TASK_VERSION, grace: options.grace ?? 200, kill: options.kill ?? ((pid) => { killed.push(pid); }),
  });
  if (broker !== undefined) await broker.listen(channel);
  const content = options.content ?? memoryContent();
  const tuning = { ...workersEnv.parse(), FNLOOM_WORKER_MIN_BYTES: 0, FNLOOM_WORKER_INLINE_AFTER: 1_000, FNLOOM_WORKER_TASK_TIMEOUT: 5_000, ...options.tuning };
  const tasks = new HubTasks({
    ports: options.ports ?? ports(), content, broker, settings: { ...tuning, poll: 20 }, enabled: options.enabled ?? (() => true), log, boot: options.boot ?? 'boot-a',
  });
  tasks.start();
  cleanups.push(async () => { await tasks.stop(); await broker?.close(); });
  return { tasks, broker, channel, content, records, killed };
}

/** One in-memory queue, store and pub/sub, shared by every hub given it. */
function ports() {
  return { queue: memoryQueue(), store: memoryStore(), pubsub: memoryPubSub() };
}

describe('worker tasks', () => {
  it('run on a worker when one is connected, its output and bytes handed back', async () => {
    const { tasks, channel, broker } = await rig();
    const worker = await fakeWorker(channel, 'local-1', answer);
    const done = await tasks.run('hub/convert', CONVERT, { bytes: [BYTES], priority: 'interactive' });
    expect(done.ranOn).toBe('worker');
    expect(done.output).toMatchObject({ kind: 'markdown' });
    expect(new TextDecoder().decode(done.blobs[0]?.bytes)).toContain('From a worker.');
    expect(worker.tasks).toHaveLength(1);
    expect(broker?.views()).toEqual([expect.objectContaining({ id: 'local-1', state: 'idle', done: 1, current: true })]);
    expect((await tasks.view()).onWorkers).toBe(1);
  });

  it('fall back to the hub when workers are switched off, none is connected, or the work is small', async () => {
    let on = false;
    const { tasks, channel } = await rig({ enabled: () => on, tuning: { FNLOOM_WORKER_MIN_BYTES: 1_000 } });
    const big = new TextEncoder().encode(`<p>${'x'.repeat(2_000)}</p>`);
    expect((await tasks.run('hub/convert', CONVERT, { bytes: [big] })).ranOn).toBe('hub');
    on = true;
    // on, with no worker connected: the hub runs it itself
    expect((await tasks.run('hub/convert', CONVERT, { bytes: [big] })).ranOn).toBe('hub');
    const worker = await fakeWorker(channel, 'local-1', answer);
    expect((await tasks.run('hub/convert', CONVERT, { bytes: [big] })).ranOn).toBe('worker');
    // under the threshold: always the hub
    expect((await tasks.run('hub/convert', CONVERT, { bytes: [BYTES] })).ranOn).toBe('hub');
    expect(worker.tasks).toHaveLength(1);
  });

  it('run in the hub without a pool (FNLOOM_WORKERS=off)', async () => {
    const { tasks } = await rig({ broker: false });
    expect((await tasks.run('hub/convert', CONVERT, { bytes: [BYTES] })).ranOn).toBe('hub');
  });

  it('are tried again on another worker when theirs goes away mid-task', async () => {
    const { tasks, channel } = await rig();
    const dying = await fakeWorker(channel, 'local-1', (_task, _blobs, socket) => { socket.destroy(); });
    const done = tasks.run('hub/convert', CONVERT, { bytes: [BYTES] });
    await expect.poll(() => dying.tasks.length).toBe(1);
    const steady = await fakeWorker(channel, 'local-2', answer);
    expect((await done).ranOn).toBe('worker');
    expect(steady.tasks).toHaveLength(1);
    expect((await tasks.view()).retried).toBe(1);
  });

  it('are poison after ending their worker twice, and not tried a third time', async () => {
    const { tasks, channel } = await rig();
    const ends: Behaviour = (_task, _blobs, socket) => { socket.destroy(); };
    const first = await fakeWorker(channel, 'local-1', ends);
    const failed = tasks.run('hub/convert', CONVERT, { bytes: [BYTES] }).catch((error: unknown) => error);
    await expect.poll(() => first.tasks.length).toBe(1);
    const second = await fakeWorker(channel, 'local-2', ends);
    const error = await failed;
    expect(error).toBeInstanceOf(TaskFailed);
    expect(error).toMatchObject({ kind: 'Poison' });
    expect(second.tasks).toHaveLength(1);
  });

  it('refuse a result that comes after its lease ended, and try the task again', async () => {
    const { tasks, channel, broker, records } = await rig({ tuning: { FNLOOM_WORKER_TASK_TIMEOUT: 1_000 }, grace: 5_000 });
    // answers, but only after the task's time is up
    const slow = await fakeWorker(channel, 'local-1', async (task, blobs, socket) => { await new Promise((resolve) => setTimeout(resolve, 1_500)); await answer(task, blobs, socket); });
    const done = tasks.run('hub/convert', CONVERT, { bytes: [BYTES] });
    await expect.poll(() => slow.tasks.length).toBe(1);
    const steady = await fakeWorker(channel, 'local-2', answer);
    expect((await done).ranOn).toBe('worker');
    expect(steady.tasks).toHaveLength(1);
    await expect.poll(() => broker?.refused ?? 0, { timeout: 3_000 }).toBe(1);
    expect(slow.cancels).toHaveLength(1);
    await expect.poll(() => slow.late).toEqual(slow.tasks);
    expect(records.some((entry) => entry.msg === 'workers.result.refused')).toBe(true);
  });

  it('cancel with their run: queued ones leave the queue, a running one is stopped and its worker ended if it can\'t stop', async () => {
    const { tasks, channel, killed } = await rig();
    const stuck = await fakeWorker(channel, 'local-1', () => undefined, 4_242);
    const running = tasks.run('hub/convert', CONVERT, { bytes: [BYTES], tags: ['run:run_a'] }).catch((error: unknown) => error);
    await expect.poll(() => stuck.tasks.length).toBe(1);
    const queued = tasks.run('hub/convert', CONVERT, { bytes: [BYTES], tags: ['run:run_a'] }).catch((error: unknown) => error);
    const other = tasks.run('hub/convert', CONVERT, { bytes: [BYTES], tags: ['run:run_b'] }).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await tasks.cancelRun('run_a')).toBeGreaterThanOrEqual(2);
    expect(await running).toMatchObject({ kind: 'Cancelled' });
    expect(await queued).toMatchObject({ kind: 'Cancelled' });
    await expect.poll(() => stuck.cancels).toHaveLength(1);
    // it never stopped: ended after the grace period
    await expect.poll(() => killed).toEqual([4_242]);
    stuck.socket.destroy();
    // the other run's task is untouched: with no worker left, the hub runs it
    expect(await other).toMatchObject({ ranOn: 'hub' });
    expect((await tasks.view()).cancelled).toBeGreaterThanOrEqual(2);
  });

  it('cancel by their caller\'s signal', async () => {
    const { tasks, channel } = await rig();
    const stuck = await fakeWorker(channel, 'local-1', () => undefined);
    const controller = new AbortController();
    const running = tasks.run('hub/convert', CONVERT, { bytes: [BYTES], signal: controller.signal }).catch((error: unknown) => error);
    await expect.poll(() => stuck.tasks.length).toBe(1);
    controller.abort();
    expect(await running).toMatchObject({ kind: 'Cancelled' });
    await expect.poll(() => stuck.cancels).toHaveLength(1);
  });

  it('answer at once when the input can\'t be done, with the error\'s name', async () => {
    const { tasks, channel } = await rig();
    // the worker says so as a worker does: a refusal it isn't worth trying again
    await fakeWorker(channel, 'local-1', async (task, _blobs, socket) => {
      await writeFrame(socket, { type: 'fail', lease: task.lease, error: 'this is not a zip file', retry: false, kind: 'ZipError' } satisfies WorkerSays);
    });
    const error = await tasks.run('hub/unzip', { maxBytes: 1_000 }, { bytes: [BYTES] }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: 'ZipError', message: 'this is not a zip file' });
    expect((await tasks.view()).retried).toBe(0);
    // in the hub too
    const inline = await rig({ broker: false });
    expect(await inline.tasks.run('hub/unzip', { maxBytes: 1_000 }, { bytes: [BYTES] }).catch((caught: unknown) => caught)).toMatchObject({ kind: 'ZipError' });
  });

  it('pack and unpack zips on a worker', async () => {
    const { tasks, channel } = await rig();
    await fakeWorker(channel, 'local-1', answer);
    const packed = await tasks.run('hub/zip', { paths: ['a.txt', 'b/c.txt'] }, { bytes: [BYTES, new TextEncoder().encode('c')] });
    expect(packed.ranOn).toBe('worker');
    const bytes = packed.blobs[0]?.bytes ?? new Uint8Array();
    expect(Buffer.from(bytes).equals(Buffer.from(zip([{ path: 'a.txt', bytes: BYTES }, { path: 'b/c.txt', bytes: new TextEncoder().encode('c') }])))).toBe(true);
    const unpacked = await tasks.run('hub/unzip', { maxBytes: 1_000_000 }, { bytes: [bytes] });
    expect(unpacked.output).toEqual({ paths: ['a.txt', 'b/c.txt'] });
  });

  it('finish on another hub when theirs holds, the result kept by key so the next asker gets it at once', async () => {
    const shared = ports();
    const content = memoryContent();
    const asking = await rig({ ports: shared, content, boot: 'boot-a', broker: true });
    const other = await rig({ ports: shared, content, boot: 'boot-b', broker: true });
    const worker = await fakeWorker(other.channel, 'local-b', answer);
    asking.tasks.hold();
    const { hash } = await content.put(BYTES);
    const key = `hub/convert:${TASK_VERSION}:${hash}:html:100`;
    // the asking hub has a worker too, but it holds: hub b leases the task and its worker runs it
    await fakeWorker(asking.channel, 'local-a', answer);
    const done = await asking.tasks.run('hub/convert', CONVERT, { hashes: [hash], size: BYTES.length, key });
    expect(done.ranOn).toBe('worker');
    expect(worker.tasks).toHaveLength(1);
    expect(new TextDecoder().decode(done.blobs[0]?.bytes)).toContain('From a worker.');
    const again = await asking.tasks.run('hub/convert', CONVERT, { hashes: [hash], size: BYTES.length, key });
    expect(again.ranOn).toBe('kept');
    expect(worker.tasks).toHaveLength(1);
  });

  it('refuse a worker with the wrong token', async () => {
    const { channel, broker } = await rig();
    const socket = connect(channel);
    const refused = await new Promise<string>((resolve) => {
      const reader = new FrameReader((frame) => { const message = HubMessage.parse(frame.message); if (message.type === 'refused') resolve(message.reason); });
      socket.on('data', (chunk: Buffer) => { reader.push(chunk); });
      socket.on('connect', () => { void writeFrame(socket, { type: 'hello', token: 'wrong', id: 'x', protocol: WORKER_PROTOCOL, version: TASK_VERSION, pid: 1, tasks: [], memoryMb: 1, done: 0, failed: 0 } satisfies WorkerSays); });
    });
    expect(refused).toBe('wrong token');
    expect(broker?.views()).toEqual([]);
    socket.destroy();
  });
});
