/**
 * The hub's worker tasks (`HubTasks`) with a broker stub whose answers a test scripts (a result, a failure of each
 * kind, a result taken over from before), so every way a queued task ends is reached without sockets: a failure kept
 * as a dead letter, run in the hub after a worker can't, a task that throws in the hub, metering of a remote worker's
 * compute, progress to the run, a paused pool's depth and a run's queued tasks cancelled, a queue that can't count,
 * dead letters that can't be read, and the capped doer.
 */
import { createHash } from 'node:crypto';
import { memoryPubSub, memoryQueue, memoryStore, type Queue } from '@ayepi/work';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { WorkerCancelled, WorkerTaskFailed, type DispatchResult, type WorkerBroker } from './broker.ts';
import { workersEnv } from './env.ts';
import { cappedDoer, HubTasks, type HubTasksOptions } from './hub-tasks.ts';
import { registerTask } from './tasks.ts';

registerTask({ name: 'test/cov-throws', run: () => Promise.reject(new Error('it threw in the hub')) });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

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

type Script = (task: string, options: { onProgress?: ((progress: { done: number; total?: number; note?: string }) => void) | undefined }) => Promise<DispatchResult | undefined>;

/** A broker stub: each `run` answers as `script` says. */
function stubBroker(script: Script) {
  const calls: string[] = [];
  const broker = {
    refused: 0,
    slots: () => ({ total: 1, used: 0 }),
    adopt: () => undefined,
    run: (task: string, _input: unknown, _inputs: unknown, options: { onProgress?: ((progress: { done: number; total?: number; note?: string }) => void) | undefined }) => { calls.push(task); return script(task, options); },
  };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the four members HubTasks reads of its broker
  return { broker: broker as unknown as WorkerBroker, calls };
}

/** Hub tasks over a stub broker. */
function rig(script: Script, options: Partial<HubTasksOptions> & { readonly noDead?: boolean } = {}) {
  const { noDead, ...given } = options;
  const { log, records } = memoryLog();
  const events: Array<Record<string, unknown>> = [];
  const progress: Array<{ run: string; fraction: number; message: string }> = [];
  const { broker, calls } = stubBroker(script);
  const dead = memoryQueue();
  const tasks = new HubTasks({
    ports: { queue: memoryQueue(), store: memoryStore(), pubsub: memoryPubSub() }, content: memoryContent(), broker,
    settings: { ...workersEnv.parse(), FNLOOM_WORKER_MIN_BYTES: 0, FNLOOM_WORKER_INLINE_AFTER: 50, FNLOOM_WORKER_ATTEMPTS: 1, poll: 10 },
    enabled: () => true, log, boot: 'boot-c', ...(noDead === true ? {} : { dead }),
    events: { task: (event) => { events.push(event); }, poisoned: (event) => { events.push({ poisoned: true, ...event }); } },
    runProgress: (run, report) => { if ('fraction' in report) progress.push({ run, fraction: report.fraction, message: report.message ?? '' }); },
    ...given,
  });
  tasks.start();
  cleanups.push(() => tasks.stop());
  return { tasks, records, events, progress, calls, dead };
}

const BYTES = new TextEncoder().encode('some bytes');

describe('a queued task', () => {
  it('that fails on its last try is kept as a dead letter, with its error', async () => {
    const content = memoryContent();
    const { hash } = await content.put(BYTES);
    const { tasks, records } = rig(() => Promise.reject(new Error('the worker broke')), { content });
    await expect(tasks.run('hub/hash', {}, { hashes: [hash], size: BYTES.length, key: 'hash-key', label: 'A hash' })).rejects.toMatchObject({ kind: 'WorkerTaskFailed' });
    await new Promise((wait) => setTimeout(wait, 5));
    await expect(tasks.run('hub/hash', {}, { bytes: [BYTES], tags: ['run:r1'] })).rejects.toMatchObject({ kind: 'WorkerTaskFailed', message: 'Error: the worker broke' });
    const all = await tasks.deadLetters();
    // newest first: the one whose input was only in memory, then the one by hash
    expect(all.map((one) => [one.retryable, one.label])).toEqual([[false, undefined], [true, 'A hash']]);
    const dead = all.slice(0, 1);
    expect(dead).toEqual([expect.objectContaining({ task: 'hub/hash', error: 'the worker broke', kind: 'Error', retryable: false, pool: 'cpu' })]);
    // the one by hash is tried again (and fails again, kept anew)
    expect(await tasks.retryDead(all[1]?.id ?? '')).toBe(true);
    expect(records.some((record) => record.msg === 'workers.dead.retried')).toBe(true);
    await expect.poll(async () => (await tasks.deadLetters()).filter((one) => one.retryable).length).toBe(1);
    expect(records.some((record) => record.msg === 'workers.dead')).toBe(true);
    await expect.poll(async () => (await tasks.view()).failed).toBe(3);
    // its input was only in this hub's memory: it can't be tried again
    await expect(tasks.retryDead(dead[0]?.id ?? '')).rejects.toMatchObject({ kind: 'Gone' });
    expect(await tasks.dropDead(dead[0]?.id ?? '')).toBe(true);
    expect(await tasks.dropDead('none')).toBe(false);
    expect(await tasks.retryDead('none')).toBe(false);
  });

  it('that its worker refuses for good is answered at once, and a cancelled one is cancelled', async () => {
    let next: Error = new WorkerTaskFailed('bad input', false, 'BadInput');
    const { tasks } = rig(() => Promise.reject(next));
    await expect(tasks.run('hub/hash', {}, { bytes: [BYTES] })).rejects.toMatchObject({ kind: 'BadInput' });
    // an input error isn't kept
    expect(await tasks.deadLetters()).toEqual([]);
    next = new WorkerTaskFailed('no kind', false);
    await expect(tasks.run('hub/hash', {}, { bytes: [BYTES] })).rejects.toMatchObject({ kind: 'WorkerTaskFailed' });
    next = new WorkerCancelled('stopped');
    await expect(tasks.run('hub/hash', {}, { bytes: [BYTES] })).rejects.toBeInstanceOf(Error);
  });

  it('runs in the hub when no worker takes it, and answers a task that throws there with its failure', async () => {
    const content = memoryContent();
    const { hash } = await content.put(BYTES);
    const { tasks, events } = rig(() => Promise.resolve(undefined), { content });
    const done = await tasks.run('hub/hash', {}, { bytes: [BYTES], tags: ['run:r2'] });
    expect(done.ranOn).toBe('hub');
    // by hash, its bytes are loaded for the hub
    expect((await tasks.run('hub/hash', {}, { hashes: [hash], size: BYTES.length })).output).toMatchObject({ hash });
    expect(done.output).toMatchObject({ size: BYTES.length });
    await expect(tasks.run('hub/hash', {}, { bytes: [] })).rejects.toMatchObject({ kind: 'BadInput' });
    expect(events.filter((one) => one['failed'] === true)).toEqual([expect.objectContaining({ task: 'hub/hash', ranOn: 'hub', failed: true })]);
    await expect(tasks.run('test/cov-throws', {}, { bytes: [BYTES] })).rejects.toMatchObject({ kind: 'WorkerTaskFailed', message: 'Error: it threw in the hub' });
  });

  it('on a remote worker is metered by the hub\'s clock, passes its progress to its run, and counts as resumed when taken over', async () => {
    const { tasks, events, progress } = rig((_task, options) => {
      options.onProgress?.({ done: 1, total: 2, note: 'half' });
      return Promise.resolve({ output: { ok: true }, blobs: [{ bytes: BYTES, mime: 'text/plain' }], worker: 'far', placement: 'remote', compute: { wallMs: 5, cpuMs: 1 }, leaseMs: 40, resumed: true });
    });
    const done = await tasks.run('hub/hash', {}, { bytes: [BYTES], tags: ['run:r3'], label: 'Hashing' });
    expect(done).toMatchObject({ ranOn: 'worker', output: { ok: true } });
    expect(new TextDecoder().decode(done.blobs[0]?.bytes)).toBe('some bytes');
    expect(events).toEqual([expect.objectContaining({ worker: 'far', placement: 'remote', wallMs: 40, cpuMs: 40, run: 'r3', bytesOut: BYTES.length })]);
    expect(progress).toEqual([{ run: 'r3', fraction: 0.5, message: 'Hashing: half' }]);
    expect((await tasks.view())).toMatchObject({ onWorkers: 1, resumed: 1 });
  });
});

describe('a paused pool', () => {
  it('keeps its tasks queued, counted in its depth, until their run is cancelled', async () => {
    const { tasks, records } = rig(() => Promise.resolve(undefined));
    await tasks.pause('cpu', true);
    const waiting = tasks.run('hub/hash', {}, { bytes: [BYTES], priority: 'background', tags: ['run:r4'] }).catch((error: unknown) => error);
    await expect.poll(async () => (await tasks.depth('cpu')).queued).toBe(1);
    expect(await tasks.depth()).toMatchObject({ queued: 1, inFlight: 0 });
    expect(await tasks.cancelRun('r4')).toBeGreaterThanOrEqual(1);
    expect(await waiting).toMatchObject({ kind: 'Cancelled' });
    expect(records.some((record) => record.msg === 'workers.run-cancelled')).toBe(true);
    await tasks.pause('cpu', false);
  });

  it('runs a person\'s task in the hub at once, its input loaded by hash', async () => {
    const content = memoryContent();
    const { hash } = await content.put(BYTES);
    const { tasks, calls } = rig(() => Promise.resolve(undefined), { content, paused: (pool) => pool === 'cpu' });
    const done = await tasks.run('hub/hash', {}, { hashes: [hash], size: BYTES.length, priority: 'interactive' });
    expect(done).toMatchObject({ ranOn: 'hub', output: { hash } });
    expect(calls).toEqual([]);
  });
});

describe('reading the queues', () => {
  it('counts nothing when its queue can\'t count or list', async () => {
    const queue = memoryQueue();
    const broken: Queue = new Proxy(queue, {
      get(target, key) {
        if (key === 'count' || key === 'list') return () => Promise.reject(new Error('cannot'));
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? (...args: unknown[]): unknown => Reflect.apply(value, target, args) : value;
      },
    });
    const { tasks } = rig(() => Promise.resolve(undefined), { ports: { queue: broken, store: memoryStore(), pubsub: memoryPubSub() } });
    expect(await tasks.depth('cpu')).toEqual({ queued: 0, oldestWaitMs: 0, inFlight: 0 });
    expect((await tasks.view()).queued).toBe(0);
  });

  it('passes over dead letters it can\'t read, and has none without a dead queue', async () => {
    const { tasks, dead } = rig(() => Promise.resolve(undefined));
    await dead.push('not json', { tags: ['type:dead', 'dead:x1'] });
    await dead.push(JSON.stringify({ id: 'x2' }), { tags: ['type:dead', 'dead:x2'] });
    expect(await tasks.deadLetters()).toEqual([]);
    expect(await tasks.retryDead('x1')).toBe(false);
    const bare = rig(() => Promise.resolve(undefined), { noDead: true });
    expect(await bare.tasks.deadLetters()).toEqual([]);
    expect(await bare.tasks.retryDead('x1')).toBe(false);
  });
});

describe('a direct task', () => {
  it('runs in the hub when the worker it was handed to fails', async () => {
    const { tasks, records } = rig(() => Promise.reject(new Error('worker gone')));
    const done = await tasks.direct('hub/hash', {}, [BYTES]);
    expect(done.ranOn).toBe('hub');
    expect(records.some((record) => record.msg === 'workers.direct.failed')).toBe(true);
    const worked = rig(() => Promise.resolve({ output: { hash: 'h' }, blobs: [], worker: 'w' }));
    expect((await worked.tasks.direct('hub/hash', {}, [BYTES])).ranOn).toBe('worker');
  });
});

describe('the capped doer', () => {
  it('takes no more than its cap, and is done once everything it took has settled', async () => {
    let cap = 2;
    const doer = cappedDoer(() => cap);
    expect(doer.available()).toBe(2);
    const releases: Array<() => void> = [];
    const task = (): Promise<void> => new Promise((resolve) => { releases.push(resolve); });
    doer.do(task);
    doer.do(() => Promise.reject(new Error('a failed task is settled too')));
    expect(doer.available()).toBe(0);
    cap = 1;
    expect(doer.available()).toBe(0);
    const done = doer.done();
    releases[0]?.();
    await done;
    expect(doer.available()).toBe(1);
  });
});
