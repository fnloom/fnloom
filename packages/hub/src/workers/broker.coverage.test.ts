/**
 * The worker broker against raw local sockets that speak the protocol by hand (no worker code): refusals (protocol,
 * token, a first message that isn't hello, a message that isn't one), waiting for a busy worker's slot and a caller
 * that gives up, inputs it can't send, answers that don't add up, time-outs and a worker that won't stop, progress,
 * draining and parking, a result on an ended lease, a worker that goes away mid-task, the wait while it starts, and
 * taking the channel over once another hub lets it go.
 */
import { randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { type RemoteGate, WorkerBroker, WorkerCancelled, WorkerLost, WorkerTaskFailed, WorkerTimedOut, type DispatchOptions } from './broker.ts';
import { workerChannel } from './paths.ts';
import { encodeFrame, FrameReader, HubMessage, WORKER_PROTOCOL } from './protocol.ts';

const TOKEN = 'a-token-long-enough-to-be-a-worker-token-for-the-broker';
const VERSION = '9.9.9';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !check(); i += 1) await new Promise((done) => setTimeout(done, 10));
  expect(check()).toBe(true);
}

/** A broker on a fresh channel. */
async function broker(options: { grace?: number; startupWait?: number; listen?: boolean; remote?: RemoteGate; killThrows?: boolean } = {}) {
  const { log, records } = memoryLog();
  const channel = workerChannel(join(tmpdir(), `fnloom-broker-${randomUUID()}`), 4_000);
  const killed: number[] = [];
  const events: string[] = [];
  const made = new WorkerBroker({
    log, clock: Date.now, token: TOKEN, version: VERSION, grace: options.grace ?? 100, kill: (pid) => { killed.push(pid); if (options.killThrows === true) throw new Error('no such process'); }, remote: options.remote,
    load: (hash) => Promise.resolve(new TextEncoder().encode(`bytes of ${hash}`)), startupWait: options.startupWait ?? 0,
    events: { refused: (event) => { events.push(`refused:${event.why}`); }, joined: () => { events.push('joined'); }, left: () => { events.push('left'); } },
  });
  if (options.listen !== false) await made.listen(channel);
  cleanups.push(() => made.close());
  return { broker: made, channel, killed, events, records };
}

/** A socket that speaks the protocol by hand, recording what the hub says. */
async function raw(channel: string) {
  const socket: Socket = connect(channel);
  const heard: HubMessage[] = [];
  const blobs: Uint8Array[][] = [];
  let closed = false;
  socket.on('data', (() => {
    const reader = new FrameReader((frame) => { heard.push(HubMessage.parse(frame.message)); blobs.push(frame.blobs); });
    return (chunk: Buffer) => { reader.push(chunk); };
  })());
  socket.on('close', () => { closed = true; });
  socket.on('error', () => undefined);
  await new Promise((resolve) => socket.on('connect', resolve));
  cleanups.push(() => { socket.destroy(); });
  return {
    socket, heard, blobs, closed: () => closed,
    say: (message: unknown, bytes: Uint8Array[] = []) => { socket.write(Buffer.concat(encodeFrame(message, bytes))); },
    of: <T extends HubMessage['type']>(type: T) => heard.filter((one): one is Extract<HubMessage, { type: T }> => one.type === type),
  };
}

/** A hello from a worker on the hub's version. */
function hello(id: string, extra: Record<string, unknown> = {}) {
  return { type: 'hello', token: TOKEN, id, protocol: WORKER_PROTOCOL, version: VERSION, pid: 4242, tasks: ['t/run'], memoryMb: 10, done: 0, failed: 0, ...extra };
}

/** A worker that joined. */
async function joined(channel: string, id = 'w', extra: Record<string, unknown> = {}) {
  const worker = await raw(channel);
  worker.say(hello(id, extra));
  await until(() => worker.of('welcome').length === 1);
  return worker;
}

function options(extra: Partial<DispatchOptions> = {}): DispatchOptions {
  return { wait: 0, timeout: 5_000, signal: new AbortController().signal, ...extra };
}

describe('the broker refuses', () => {
  it('another protocol, a wrong token, a first message that isn\'t hello, and a message that is no message', async () => {
    const { channel, events } = await broker();
    const old = await raw(channel);
    old.say(hello('old', { protocol: WORKER_PROTOCOL + 1 }));
    await until(() => old.of('refused').length === 1);
    expect(old.of('refused')[0]?.reason).toContain(`protocol ${WORKER_PROTOCOL}`);
    const wrong = await raw(channel);
    wrong.say(hello('wrong', { token: 'x'.repeat(TOKEN.length) }));
    await until(() => wrong.of('refused').length === 1);
    expect(wrong.of('refused')[0]?.reason).toBe('wrong token');
    expect(events).toEqual(['refused:protocol', 'refused:token']);
    const rude = await raw(channel);
    rude.say({ type: 'status', memoryMb: 1, done: 0, failed: 0 });
    await until(() => rude.closed());
    const garbled = await joined(channel, 'garbled');
    garbled.say({ type: 'what' });
    await until(() => garbled.closed());
  });

  it('remote workers when it has no gate for them', async () => {
    const { broker: made, events } = await broker();
    const sent: unknown[] = [];
    const handlers: { frame?: (frame: { message: unknown; blobs: Uint8Array[] }) => void } = {};
    made.acceptRemote((channelEvents) => {
      handlers.frame = (frame) => { channelEvents.frame(frame); };
      return { kind: 'remote', address: '10.1.1.1', send: (message) => { sent.push(message); return Promise.resolve(true); }, close: () => undefined, closed: false };
    });
    expect(sent[0]).toMatchObject({ type: 'challenge' });
    handlers.frame?.({ message: hello('far'), blobs: [] });
    await until(() => sent.length === 2);
    expect(sent[1]).toEqual({ type: 'refused', reason: 'this hub takes no remote workers' });
    expect(events).toEqual(['refused:remote off']);
  });
});

describe('remote sockets', () => {
  /** A remote socket handed to the broker: what it was sent, and a way to say a frame. */
  function remoteSocket(made: WorkerBroker, address: string) {
    const sent: unknown[] = [];
    const state = { closed: false };
    const handlers: { frame?: (frame: { message: unknown; blobs: Uint8Array[] }) => void } = {};
    made.acceptRemote((events) => {
      handlers.frame = (frame) => { events.frame(frame); };
      return { kind: 'remote', address, send: (message) => { sent.push(message); return Promise.resolve(true); }, close: () => { if (!state.closed) { state.closed = true; events.close(); } }, get closed() { return state.closed; } };
    });
    return { sent, state, say: (message: unknown) => { handlers.frame?.({ message, blobs: [] }); } };
  }

  it('are turned away at once from an address refused too often this minute', async () => {
    const { broker: made } = await broker({ remote: { check: () => Promise.resolve({ refused: 'no' }) } });
    for (let i = 0; i < 20; i += 1) {
      const one = remoteSocket(made, '10.9.9.9');
      one.say(hello(`try-${i}`));
      await until(() => one.state.closed);
    }
    const last = remoteSocket(made, '10.9.9.9');
    await until(() => last.state.closed);
    expect(last.sent).toEqual([{ type: 'refused', reason: 'too many refused tries from this address: wait a minute' }]);
    // another address is still challenged
    expect(remoteSocket(made, '10.9.9.8').sent[0]).toMatchObject({ type: 'challenge' });
  });

  it('are closed when checking their proof fails', async () => {
    const { broker: made, records } = await broker({ remote: { check: () => Promise.reject(new Error('the store is down')) } });
    const one = remoteSocket(made, '10.7.7.7');
    one.say(hello('checked'));
    await until(() => one.state.closed);
    expect(records.some((record) => record.msg === 'workers.hello.failed')).toBe(true);
  });
});

describe('the broker runs tasks', () => {
  it('hands a busy worker\'s next free slot to a waiting caller, and lets a caller give up', async () => {
    const { broker: made, channel } = await broker();
    const changes: number[] = [];
    const stop = made.onChange(() => { changes.push(1); });
    const worker = await joined(channel, 'busy');
    expect(made.slots()).toEqual({ total: 1, used: 0 });
    const first = made.run('t/run', { n: 1 }, [{ bytes: new Uint8Array([1]) }], options());
    await until(() => worker.of('task').length === 1);
    expect(made.views()[0]).toMatchObject({ state: 'busy', task: 't/run' });
    // a second caller waits for the slot
    const second = made.run('t/run', { n: 2 }, [], options({ wait: 5_000 }));
    // a third gives up while it waits
    const giveUp = new AbortController();
    const third = made.run('t/run', { n: 3 }, [], options({ wait: 5_000, signal: giveUp.signal }));
    giveUp.abort();
    await expect(third).rejects.toBeInstanceOf(WorkerCancelled);
    // one already cancelled never waits
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(made.run('t/run', {}, [], options({ signal: cancelled.signal }))).rejects.toBeInstanceOf(WorkerCancelled);
    const [task] = worker.of('task');
    worker.say({ type: 'result', lease: task?.lease, output: { ok: 1 }, mimes: ['text/plain'] }, [new TextEncoder().encode('one')]);
    const done = await first;
    expect(done).toMatchObject({ output: { ok: 1 }, worker: 'busy', placement: 'local' });
    expect(new TextDecoder().decode(done?.blobs[0]?.bytes)).toBe('one');
    await until(() => worker.of('task').length === 2);
    const next = worker.of('task')[1];
    worker.say({ type: 'fail', lease: next?.lease, error: 'it broke', retry: false, kind: 'Broken' });
    await expect(second).rejects.toMatchObject({ message: 'it broke', retry: false, kind: 'Broken' });
    expect(changes.length).toBeGreaterThan(0);
    stop();
    const count = changes.length;
    made.park();
    expect(changes.length).toBe(count);
  });

  it('loads inputs by hash or by function, refuses an input with no bytes, and refuses blobs that don\'t match their types', async () => {
    const { broker: made, channel } = await broker();
    const worker = await joined(channel, 'inputs');
    await expect(made.run('t/run', {}, [{ size: 3 }], options())).rejects.toMatchObject({ kind: 'BadInput' });
    const loaded = made.run('t/run', {}, [{ hash: 'abc' }, { load: () => Promise.resolve(new TextEncoder().encode('loaded')) }], options());
    await until(() => worker.of('task').length === 1);
    expect(worker.blobs.at(-1)?.map((blob) => new TextDecoder().decode(blob))).toEqual(['bytes of abc', 'loaded']);
    worker.say({ type: 'result', lease: worker.of('task')[0]?.lease, output: null, mimes: ['a', 'b'] }, [new Uint8Array([1])]);
    await expect(loaded).rejects.toBeInstanceOf(WorkerTaskFailed);
  });

  it('passes progress on, reads status and draining, and parks local workers', async () => {
    const { broker: made, channel } = await broker();
    const worker = await joined(channel, 'reporter');
    const progress: unknown[] = [];
    const running = made.run('t/run', {}, [], options({ onProgress: (one) => { progress.push(one); } }));
    await until(() => worker.of('task').length === 1);
    const lease = worker.of('task')[0]?.lease;
    worker.say({ type: 'progress', lease, done: 1, total: 4, note: 'a quarter' });
    worker.say({ type: 'progress', lease: 'not-a-lease', done: 1 });
    await until(() => progress.length === 1);
    expect(progress).toEqual([{ done: 1, total: 4, note: 'a quarter' }]);
    worker.say({ type: 'status', memoryMb: 77, done: 5, failed: 1 });
    await until(() => made.views()[0]?.memoryMb === 77);
    expect(made.views()[0]).toMatchObject({ done: 5, failed: 1 });
    worker.say({ type: 'result', lease, output: 'ok', mimes: [] });
    await running;
    expect(made.park()).toBe(1);
    await until(() => worker.of('park').length === 1);
    expect(made.views()[0]?.state).toBe('parked');
    expect(made.park()).toBe(0);
    const other = await joined(channel, 'drainer', { gpus: [{ name: 'Big GPU', vramMb: 24_000 }], host: 'box', cpus: 8 });
    expect(made.views().find((one) => one.id === 'drainer')).toMatchObject({ gpus: [{ name: 'Big GPU', vramMb: 24_000 }], host: 'box', cpus: 8 });
    other.say({ type: 'draining' });
    await until(() => made.views().some((one) => one.id === 'drainer' && one.state === 'draining'));
  });

  it('times a task out, asks the worker to stop, and ends a local worker that doesn\'t; a late result is refused', async () => {
    const { broker: made, channel, killed, records } = await broker({ grace: 250 });
    const worker = await joined(channel, 'slowpoke');
    const timedOut = made.run('t/run', {}, [], options({ timeout: 30 }));
    await expect(timedOut).rejects.toBeInstanceOf(WorkerTimedOut);
    expect(made.views()[0]?.state).toBe('stopping');
    await until(() => worker.of('cancel').length === 1);
    await until(() => killed.length === 1);
    expect(killed).toEqual([4242]);
    expect(records.some((record) => record.msg === 'workers.ended')).toBe(true);
    // a second worker answers a stopped task in time: its slot is free again
    const quick = await joined(channel, 'quick');
    const again = made.run('t/run', {}, [], options({ timeout: 30 }));
    await expect(again).rejects.toBeInstanceOf(WorkerTimedOut);
    await until(() => quick.of('cancel').length === 1);
    const lease = quick.of('cancel')[0]?.lease;
    quick.say({ type: 'fail', lease, error: 'stopped', retry: false });
    await until(() => made.views().find((one) => one.id === 'quick')?.state === 'idle');
    // a result on a lease nobody waits for is refused as late
    quick.say({ type: 'result', lease: 'long-gone', output: 1, mimes: [] });
    await until(() => quick.of('late').length === 1);
    expect(made.refused).toBe(1);
  });

  it('logs a frame it can\'t read, and a worker it can\'t end', async () => {
    const { broker: made, channel, records, killed } = await broker({ grace: 50, killThrows: true });
    await joined(channel, 'unkillable');
    await expect(made.run('t/run', {}, [], options({ timeout: 20 }))).rejects.toBeInstanceOf(WorkerTimedOut);
    await until(() => killed.length === 1);
    expect(records.some((record) => record.msg === 'workers.end.failed')).toBe(true);
    const garbled = await joined(channel, 'garbled');
    const tiny = Buffer.alloc(4);
    tiny.writeUInt32LE(3, 0);
    garbled.socket.write(tiny);
    await until(() => records.some((record) => record.msg === 'workers.frame.bad'));
  });

  it('settles a task as lost when its local worker goes away', async () => {
    const { broker: made, channel, events } = await broker();
    const worker = await joined(channel, 'leaver');
    const running = made.run('t/run', {}, [], options());
    await until(() => worker.of('task').length === 1);
    worker.socket.destroy();
    await expect(running).rejects.toBeInstanceOf(WorkerLost);
    await until(() => events.includes('left'));
  });

  it('waits for its workers while it starts, then has the hub run what none serves', async () => {
    const { broker: made } = await broker({ startupWait: 60 });
    const started = Date.now();
    expect(await made.run('t/run', {}, [], options({ wait: 5_000 }))).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
  });

  it('gives callers still waiting nothing when it closes', async () => {
    const { broker: made, channel } = await broker();
    const worker = await joined(channel, 'closer');
    const first = made.run('t/run', {}, [], options());
    await until(() => worker.of('task').length === 1);
    const waiting = made.run('t/run', {}, [], options({ wait: 5_000 }));
    await made.close();
    await expect(first).rejects.toBeInstanceOf(Error);
    expect(await waiting).toBeUndefined();
  });
});

describe('the local channel', () => {
  it('is taken once the hub holding it lets it go, and a wait can be stopped', async () => {
    const holder = await broker();
    const next = await broker({ listen: false });
    const waited: unknown[] = [];
    const taking = next.broker.listenWhenFree(holder.channel, { every: 20, waiting: (error) => { waited.push(error); } });
    await until(() => waited.length === 1);
    expect(next.broker.listening).toBe(false);
    await holder.broker.close();
    expect(await taking).toBe(true);
    expect(next.broker.listening).toBe(true);
    // a third waits, then is stopped
    const third = await broker({ listen: false });
    const stop = new AbortController();
    const waiting = third.broker.listenWhenFree(holder.channel, { every: 20, signal: stop.signal });
    await new Promise((done) => setTimeout(done, 40));
    stop.abort();
    expect(await waiting).toBe(false);
    await third.broker.close();
    expect(await third.broker.listenWhenFree(holder.channel)).toBe(false);
  });
});
