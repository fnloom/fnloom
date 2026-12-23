/**
 * The hub's worker tasks run in the hub (no workers), and what is around them: system zips packed and unpacked as tasks
 * (`taskZips`, a damaged zip refused with `ZipError`), the inputs each task refuses, and the worker channel's frames
 * and sockets refusing what is cut short, too long or not binary.
 */
import { createServer, connect, type AddressInfo, type Socket } from 'node:net';
import { memoryPubSub, memoryQueue, memoryStore } from '@ayepi/work';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { ZipError } from '../link/package/zip.ts';
import { memoryLog } from '../testing.ts';
import { workersEnv } from './env.ts';
import { HubTasks, TaskFailed } from './hub-tasks.ts';
import { encodeFrame, FrameReader, socketChannel, taskInputs, writeFrame, wsChannel, type Frame } from './protocol.ts';
import { HUB_TASKS, PicturesOutput } from './tasks.ts';
import { madePdf } from '../resources/testing.ts';
import { taskZips } from './zips.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The port a server listens on. */
function portOf(address: string | AddressInfo | null): number {
  return address !== null && typeof address === 'object' ? address.port : 0;
}

/** A hub's tasks with no workers: everything runs in the hub. */
function hubTasks(): HubTasks {
  const tasks = new HubTasks({
    ports: { queue: memoryQueue(), store: memoryStore(), pubsub: memoryPubSub() },
    content: { put: () => Promise.reject(new Error('no content here')), bytes: () => Promise.reject(new Error('no content here')) },
    broker: undefined, settings: { ...workersEnv.parse(), FNLOOM_WORKERS: 'off', poll: 20 }, enabled: () => true, log: memoryLog().log, boot: 'boot-z',
  });
  tasks.start();
  cleanups.push(() => tasks.stop());
  return tasks;
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe('system zips as tasks', () => {
  it('pack and unpack entries as they were', async () => {
    const tasks = hubTasks();
    const zips = taskZips(() => tasks);
    const zipped = await zips.zip([{ path: 'a.txt', bytes: text('first') }, { path: 'dir/b.txt', bytes: text('second') }]);
    const entries = await zips.unzip({ bytes: zipped }, 1_000_000);
    expect(entries.map((entry) => [entry.path, new TextDecoder().decode(entry.bytes)])).toEqual([['a.txt', 'first'], ['dir/b.txt', 'second']]);
  });

  it('refuse a damaged zip with ZipError, and pass other failures on', async () => {
    const tasks = hubTasks();
    const zips = taskZips(() => tasks);
    await expect(zips.unzip({ bytes: text('not a zip at all') }, 1_000)).rejects.toBeInstanceOf(ZipError);
    await expect(zips.unzip({ bytes: text('x'), hash: 'f'.repeat(64) }, 1_000)).rejects.toBeInstanceOf(ZipError);
    const failing = taskZips(() => ({ run: () => Promise.reject(new TaskFailed('gone', 'Gone')) }));
    await expect(failing.unzip({ bytes: text('x') }, 1_000)).rejects.toThrow('gone');
  });

  it('fail when the zip task gives back no zip', async () => {
    const empty = taskZips(() => ({ run: () => Promise.resolve({ output: {}, blobs: [], ranOn: 'hub' as const }) }));
    await expect(empty.zip([])).rejects.toThrow('hub/zip gave no zip');
    const short = taskZips(() => ({ run: () => Promise.resolve({ output: { paths: ['a', 'b'] }, blobs: [{ bytes: text('A'), mime: 'x' }], ranOn: 'hub' as const }) }));
    expect((await short.unzip({ bytes: text('z') }, 10)).map((entry) => entry.bytes.length)).toEqual([1, 0]);
  });
});

describe('hub tasks refuse inputs they can\'t take', () => {
  it('a document that can\'t be read, saying why', async () => {
    const input = { type: 'excel', location: 'hub://resources/a.xls', name: 'a.xls', maxRows: 10 };
    const refused = hubTasks().run('hub/convert', input, { bytes: [new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])] });
    await expect(refused).rejects.toMatchObject({ name: 'TaskFailed', kind: 'DocumentError' });
    await expect(refused).rejects.toThrow('save it as .xlsx or CSV');
  });

  it('in the hub, as TaskFailed with the refusal\'s kind', async () => {
    const tasks = hubTasks();
    await expect(tasks.run('hub/hash', {}, { bytes: [] })).rejects.toMatchObject({ kind: 'BadInput' });
    await expect(tasks.run('hub/zip', { paths: ['a', 'b'] }, { bytes: [text('one')] })).rejects.toMatchObject({ kind: 'BadInput' });
    const stat = { uri: 'hub://resources/a.txt', name: 'a.txt', type: 'file', size: 3, mime: 'text/plain', version: 'v1' };
    await expect(tasks.run('hub/section', { sectioner: 'nope', minChars: 1, maxChars: 10, stat }, { bytes: [text('abc')] })).rejects.toMatchObject({ kind: 'BadInput' });
    await expect(tasks.run('hub/section', { sectioner: 'nope', minChars: 1, maxChars: 10, stat }, { bytes: [] })).rejects.toMatchObject({ kind: 'BadInput' });
    await expect(tasks.run('test/not-registered', {}, { bytes: [] })).rejects.toMatchObject({ kind: 'NoTask' });
  });

  it('answer a document converters decline as declined', async () => {
    const convert = HUB_TASKS.get('hub/convert');
    const made = await convert?.run({ type: 'nothing-converts-this', location: 'hub://x', name: 'x.bin', maxRows: 10 }, [new Uint8Array([0, 1, 2])], new AbortController().signal, () => undefined);
    expect(made?.output).toEqual({ declined: true });
  });
});

describe('a scanned pdf\'s pictures', () => {
  it('come back one per page, a page with no picture as null, with progress per page', async () => {
    const pdf = madePdf([
      { kind: 'bitmap', width: 2, height: 2, channels: 1, samples: new Uint8Array([0, 255, 255, 0]) },
      { kind: 'text', text: 'no picture here' },
    ]);
    const progress: Array<[number, number | undefined]> = [];
    const made = await HUB_TASKS.get('hub/pdf-pictures')?.run({}, [pdf], new AbortController().signal, (done, total) => { progress.push([done, total]); });
    const output = PicturesOutput.parse(made?.output);
    expect(output.pages).toBe(2);
    expect(output.images[0]).toMatchObject({ page: 1, width: 2, height: 2, blob: 0 });
    expect(output.images[1]).toBeNull();
    expect(made?.blobs).toHaveLength(1);
    expect(progress.length).toBeGreaterThan(0);
  });
});

describe('worker frames, cut short or too long', () => {
  /** A frame's bytes with its body changed by `change`. */
  function body(change: (body: Buffer) => Buffer): Buffer {
    const whole = Buffer.concat(encodeFrame({ type: 'x' }, [new Uint8Array([1, 2])]));
    const changed = change(whole.subarray(4));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(changed.length, 0);
    return Buffer.concat([head, changed]);
  }
  const read = (bytes: Buffer): Frame[] => {
    const frames: Frame[] = [];
    new FrameReader((frame) => { frames.push(frame); }).push(bytes);
    return frames;
  };

  it('are refused', () => {
    expect(() => read(body((b) => { const copy = Buffer.from(b); copy.writeUInt32LE(10_000, 0); return copy; }))).toThrow('shorter than its message says');
    expect(() => read(body((b) => Buffer.concat([b, Buffer.from([0])])))).toThrow('longer than its message and blobs');
    // the blob count says two, the second has no length
    expect(() => read(body((b) => { const copy = Buffer.from(b); copy.writeUInt32LE(2, 4 + 12); return copy; }))).toThrow('shorter than its blobs say');
    // the blob's length is past the end
    expect(() => read(body((b) => { const copy = Buffer.from(b); copy.writeUInt32LE(99, 4 + 12 + 4); return copy; }))).toThrow('shorter than its blobs say');
    const tiny = Buffer.alloc(4);
    tiny.writeUInt32LE(3, 0);
    expect(() => read(tiny)).toThrow('can\'t be read');
  });

  it('put files in the places they name, and refuse fewer inputs than that', () => {
    const file = { at: 1, path: '/f', size: 1 };
    expect(taskInputs([text('a'), text('c')], [file], () => text('b')).map((one) => new TextDecoder().decode(one))).toEqual(['a', 'b', 'c']);
    expect(() => taskInputs([], [{ at: 1, path: '/f', size: 1 }], () => text('b'))).toThrow('fewer inputs than its files say');
  });
});

describe('worker channels', () => {
  it('over a socket: a bad frame is reported and the socket closed; a write to a closed socket is false', async () => {
    const accepted: Socket[] = [];
    const server = createServer((socket) => { accepted.push(socket); });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    cleanups.push(() => new Promise<void>((resolve) => { for (const one of accepted) one.destroy(); server.close(() => { resolve(); }); }));
    const socket = connect(portOf(server.address()), '127.0.0.1');
    await new Promise((resolve) => socket.on('connect', resolve));
    const seen: string[] = [];
    const channel = socketChannel(socket, { frame: () => { seen.push('frame'); }, close: () => { seen.push('close'); }, bad: () => { seen.push('bad'); } });
    for (let i = 0; i < 100 && accepted.length === 0; i += 1) await new Promise((done) => setTimeout(done, 5));
    const tiny = Buffer.alloc(4);
    tiny.writeUInt32LE(3, 0);
    accepted[0]?.write(tiny);
    for (let i = 0; i < 100 && !seen.includes('close'); i += 1) await new Promise((done) => setTimeout(done, 5));
    expect(seen).toEqual(['bad', 'close']);
    expect(channel.closed).toBe(true);
    expect(await channel.send({ type: 'late' })).toBe(false);
    expect(await writeFrame(socket, { type: 'late' })).toBe(false);
  });

  it('over a WebSocket: text frames are bad, a closed socket sends nothing, a frame too large is not sent', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => { server.on('listening', resolve); });
    const peers: WebSocket[] = [];
    server.on('connection', (ws) => { peers.push(ws); });
    cleanups.push(() => new Promise<void>((resolve) => { for (const one of peers) one.terminate(); server.close(() => { resolve(); }); }));
    const ws = new WebSocket(`ws://127.0.0.1:${portOf(server.address())}`);
    const seen: string[] = [];
    const channel = wsChannel(ws, 'remote', '10.0.0.1', { frame: () => { seen.push('frame'); }, close: () => { seen.push('close'); }, bad: () => { seen.push('bad'); } });
    expect(await channel.send({ type: 'late' })).toBe(false);
    await new Promise((resolve) => ws.on('open', resolve));
    for (let i = 0; i < 100 && peers.length === 0; i += 1) await new Promise((done) => setTimeout(done, 5));
    expect(channel.address).toBe('10.0.0.1');
    expect(await channel.send({ type: 'late', lease: 'l' })).toBe(true);
    peers[0]?.send('text, not binary');
    for (let i = 0; i < 100 && !seen.includes('close'); i += 1) await new Promise((done) => setTimeout(done, 5));
    expect(seen).toEqual(['bad', 'close']);
    expect(channel.closed).toBe(true);
  });
});
