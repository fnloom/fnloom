/**
 * The worker protocol, the same on both transports: the local pool's channel (a named pipe on Windows, a Unix socket
 * elsewhere) and a remote worker's WebSocket (`/workers` on the hub's port, wss when the hub answers https). Every
 * message is a frame: a small JSON message and any number of byte blobs beside it, so bytes never pass through JSON.
 *
 *   [u32 frame length] [u32 JSON length] [JSON] [u32 blob count] ([u32 blob length] [blob])*
 *
 * On a WebSocket each binary message is one whole frame.
 *
 * A local worker speaks first (`hello`, with the token the hub keeps in its data folder). A remote worker waits for the
 * hub's `challenge` and answers with `hello` carrying its proof (`auth`: a pool token, a one-time join token with the
 * key it uses from then on, or its signature over the challenge with that key). The hub answers `welcome` or
 * `refused`. Then the hub sends `task` (a lease, the task's name and input, its input bytes as blobs, or for a local
 * worker the paths of inputs it may read itself), `cancel` and `park`; the worker sends `result`, `fail`, `progress`,
 * `status` and `draining`. Every message about a task names its lease: a result on a lease that is no longer current
 * is refused (`late`); one the hub takes is acknowledged (`took`), so a worker that lost its connection sends again
 * only what the hub may not have had.
 *
 * Leases are tokens the hub signs (`leases.ts`), naming the queue item they are for, so a worker that kept running
 * while its hub restarted (or its connection dropped) hands its result to whichever hub it reaches next.
 */
import type { Socket } from 'node:net';
import type { WebSocket } from 'ws';
import { z } from 'zod';

/** The protocol version a worker and the hub must share. */
export const WORKER_PROTOCOL = 2;

/** The largest frame either side accepts: the largest input or output a task moves. */
export const MAX_FRAME = 1024 * 1024 * 1024;

/** A task's output bytes, each with its media type. */
export interface Blob {
  readonly bytes: Uint8Array;
  readonly mime: string;
}

const Json = z.json();

/** How a remote worker proves who it is. */
export const WorkerAuth = z.discriminatedUnion('kind', [
  /** A pool token (reusable: every worker of a pool, a cluster's pods), sent on each connection over TLS. */
  z.object({ kind: z.literal('pool'), token: z.string().min(1).max(512) }),
  /**
   * A one-time join token an admin made, the public key (Ed25519, SPKI DER, base64) the worker uses from now on, and its
   * signature over the hub's challenge with that key (a join without one is refused).
   */
  z.object({ kind: z.literal('join'), token: z.string().min(1).max(512), key: z.string().min(1).max(512), signature: z.string().min(1).max(512).optional() }),
  /** A worker that joined before: its public key and its signature over the hub's challenge. */
  z.object({ kind: z.literal('key'), key: z.string().min(1).max(512), signature: z.string().min(1).max(512) }),
]);
export type WorkerAuth = z.infer<typeof WorkerAuth>;

/** A GPU a worker has. */
export const WorkerGpu = z.object({ name: z.string().max(200), vramMb: z.number().min(0) });

/** A worker's hello. */
export const WorkerHello = z.object({
  type: z.literal('hello'),
  /** A local worker's token (the data folder's); empty for a remote worker, which sends `auth`. */
  token: z.string(),
  auth: WorkerAuth.optional(),
  id: z.string().min(1).max(64), protocol: z.number().int(), version: z.string(), pid: z.number().int(),
  tasks: z.array(z.string()), memoryMb: z.number(), done: z.number().int().min(0), failed: z.number().int().min(0),
  /** How many tasks it runs at once. */
  slots: z.number().int().min(1).max(256).default(1),
  /** The pools it asks to serve (a remote worker is held to the pool its token names). */
  pools: z.array(z.string().max(64)).max(16).default(['cpu']),
  labels: z.array(z.string().max(64)).max(32).default([]),
  /** Leases it still runs, or holds results for, from before this connection (another hub's, or before a drop). */
  holding: z.array(z.string().max(512)).max(256).default([]),
  /** A local worker: the content folder it may read, so the hub can hand it paths instead of bytes. */
  contentDir: z.string().max(4_096).optional(),
  host: z.string().max(253).optional(),
  cpus: z.number().int().min(0).optional(),
  gpus: z.array(WorkerGpu).max(16).optional(),
  /** It runs under Node's permission model. */
  sandboxed: z.boolean().optional(),
});
export type WorkerHello = z.input<typeof WorkerHello>;

/** What a worker says. */
export const WorkerMessage = z.discriminatedUnion('type', [
  WorkerHello,
  z.object({ type: z.literal('status'), memoryMb: z.number(), done: z.number().int().min(0), failed: z.number().int().min(0) }),
  /** A task's output and blobs, and what it took (`compute`: wall and CPU milliseconds, for metering). */
  z.object({ type: z.literal('result'), lease: z.string(), output: Json, mimes: z.array(z.string()), compute: z.object({ wallMs: z.number().min(0), cpuMs: z.number().min(0) }).optional() }),
  z.object({ type: z.literal('fail'), lease: z.string(), error: z.string(), retry: z.boolean(), kind: z.string().optional() }),
  /** How far a task has got: `done` of `total` (any unit), and what it is doing now. */
  z.object({ type: z.literal('progress'), lease: z.string(), done: z.number().min(0), total: z.number().min(0).optional(), note: z.string().max(200).optional() }),
  /** It is stopping: no new tasks; what it runs it finishes or gives back. */
  z.object({ type: z.literal('draining') }),
]);
export type WorkerMessage = z.infer<typeof WorkerMessage>;
/** A message as a worker sends it (defaults may be left out). */
export type WorkerSays = z.input<typeof WorkerMessage>;

/** An input a local worker reads itself: its place among the task's inputs, its path and size. */
export const TaskFile = z.object({ at: z.number().int().min(0), path: z.string().max(4_096), size: z.number().int().min(0) });
export type TaskFile = z.infer<typeof TaskFile>;

/** What the hub says. */
export const HubMessage = z.discriminatedUnion('type', [
  /** To a remote worker as it connects: sign this (a worker that joined before) or bring a token. */
  z.object({ type: z.literal('challenge'), nonce: z.string(), protocol: z.number().int() }),
  /** The worker is in: the name the hub knows it by, the pools it serves, and whether it was just paired. */
  z.object({ type: z.literal('welcome'), name: z.string().optional(), pools: z.array(z.string()).optional(), paired: z.boolean().optional() }),
  z.object({ type: z.literal('refused'), reason: z.string() }),
  /** A task: inputs at the places `files` names are read from those paths; the blobs fill the other places, in order. */
  z.object({ type: z.literal('task'), lease: z.string(), task: z.string(), input: Json, files: z.array(TaskFile).optional() }),
  z.object({ type: z.literal('cancel'), lease: z.string() }),
  /** A result the hub didn't take (its lease had moved on, or nobody waits for it any more). */
  z.object({ type: z.literal('late'), lease: z.string() }),
  /** A result the hub took. */
  z.object({ type: z.literal('took'), lease: z.string() }),
  /** The admin switched the local pool off: a local worker ends once it has finished what it runs. */
  z.object({ type: z.literal('park') }),
]);
export type HubMessage = z.infer<typeof HubMessage>;

/** A task's inputs in order: the blobs, with the files read from their paths put in their places. */
export function taskInputs(blobs: readonly Uint8Array[], files: readonly TaskFile[], read: (file: TaskFile) => Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const at = new Map(files.map((file) => [file.at, file]));
  let blob = 0;
  for (let i = 0; i < blobs.length + files.length; i += 1) {
    const file = at.get(i);
    if (file !== undefined) {
      out.push(read(file));
      continue;
    }
    const next = blobs[blob];
    blob += 1;
    if (next === undefined) throw new Error('a task has fewer inputs than its files say');
    out.push(next);
  }
  return out;
}

/** One frame: its message (unparsed JSON) and its blobs. */
export interface Frame {
  readonly message: unknown;
  readonly blobs: Uint8Array[];
}

/** Encode a frame. */
export function encodeFrame(message: unknown, blobs: readonly Uint8Array[] = []): Buffer[] {
  const json = Buffer.from(JSON.stringify(message), 'utf8');
  const lengths = Buffer.alloc(4 * blobs.length);
  blobs.forEach((blob, i) => { lengths.writeUInt32LE(blob.length, 4 * i); });
  const total = 4 + json.length + 4 + blobs.reduce((sum, blob) => sum + 4 + blob.length, 0);
  if (total > MAX_FRAME) throw new Error(`a frame of ${total} bytes is over the ${MAX_FRAME} a worker channel takes`);
  const head = Buffer.alloc(12);
  head.writeUInt32LE(total, 0);
  head.writeUInt32LE(json.length, 4);
  const count = Buffer.alloc(4);
  count.writeUInt32LE(blobs.length, 0);
  const parts: Buffer[] = [head.subarray(0, 8), json, count];
  blobs.forEach((blob, i) => { parts.push(lengths.subarray(4 * i, 4 * i + 4), Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)); });
  return parts;
}

/** The largest piece a frame is written in: a big input goes out a piece at a time, letting the loop run between. */
const PIECE = 1024 * 1024;

/**
 * Write a frame to a socket, in pieces of at most `PIECE` bytes, waiting for the socket to drain between them, so
 * sending a 20 MB file never copies it all in one turn of the loop. Resolves once the socket took the last piece
 * (false when the socket is gone).
 */
export function writeFrame(socket: Socket, message: unknown, blobs: readonly Uint8Array[] = []): Promise<boolean> {
  // one frame at a time per socket: a frame written in pieces is never cut by another
  const before = writing.get(socket) ?? Promise.resolve(true);
  const next = before.then(() => writeNow(socket, message, blobs), () => writeNow(socket, message, blobs));
  writing.set(socket, next);
  return next;
}

/** Whether a socket has closed, read now. */
function gone(socket: Socket): boolean {
  return socket.destroyed;
}

/** The last frame each socket is writing. */
const writing = new WeakMap<Socket, Promise<boolean>>();

async function writeNow(socket: Socket, message: unknown, blobs: readonly Uint8Array[]): Promise<boolean> {
  if (socket.destroyed || !socket.writable) return false;
  const parts = encodeFrame(message, blobs).flatMap((part) => {
    if (part.length <= PIECE) return [part];
    const pieces: Buffer[] = [];
    for (let at = 0; at < part.length; at += PIECE) pieces.push(part.subarray(at, at + PIECE));
    return pieces;
  });
  for (const [i, part] of parts.entries()) {
    if (gone(socket)) return false;
    const last = i === parts.length - 1;
    const written = await new Promise<boolean>((resolve) => {
      const more = socket.write(part, last ? (error) => { resolve(error === undefined || error === null); } : undefined);
      if (last) return;
      if (more) { resolve(true); return; }
      const done = (): void => { socket.off('drain', done); socket.off('close', done); resolve(!socket.destroyed); };
      socket.once('drain', done);
      socket.once('close', done);
    });
    if (!written) return false;
  }
  return true;
}

/**
 * Reads frames from a stream of chunks: `push` each chunk, and each whole frame is handed to `onFrame`. A frame that
 * says it is larger than `MAX_FRAME`, or doesn't add up, throws (the caller closes the channel).
 */
export class FrameReader {
  readonly #onFrame: (frame: Frame) => void;
  #chunks: Buffer[] = [];
  #buffered = 0;
  /** The length of the frame being read (after its length field), once known. */
  #need: number | undefined;

  constructor(onFrame: (frame: Frame) => void) {
    this.#onFrame = onFrame;
  }

  push(chunk: Buffer): void {
    this.#chunks.push(chunk);
    this.#buffered += chunk.length;
    for (;;) {
      if (this.#need === undefined) {
        if (this.#buffered < 4) return;
        const need = this.#take(4).readUInt32LE(0);
        if (need > MAX_FRAME || need < 8) throw new Error(`a frame of ${need} bytes can't be read`);
        this.#need = need;
      }
      if (this.#buffered < this.#need) return;
      const frame = this.#take(this.#need);
      this.#need = undefined;
      this.#onFrame(decodeBody(frame));
    }
  }

  /** Take `n` bytes off the front of what is buffered. */
  #take(n: number): Buffer {
    const whole = this.#chunks.length === 1 ? this.#chunks[0] ?? Buffer.alloc(0) : Buffer.concat(this.#chunks, this.#buffered);
    const out = whole.subarray(0, n);
    const rest = whole.subarray(n);
    this.#chunks = rest.length === 0 ? [] : [rest];
    this.#buffered = rest.length;
    return out;
  }
}

/** A frame's body (after its length): the JSON message and the blobs. */
function decodeBody(body: Buffer): Frame {
  const jsonLength = body.readUInt32LE(0);
  if (4 + jsonLength + 4 > body.length) throw new Error('a frame is shorter than its message says');
  const message: unknown = JSON.parse(body.toString('utf8', 4, 4 + jsonLength));
  let at = 4 + jsonLength;
  const count = body.readUInt32LE(at);
  at += 4;
  const blobs: Uint8Array[] = [];
  for (let i = 0; i < count; i += 1) {
    if (at + 4 > body.length) throw new Error('a frame is shorter than its blobs say');
    const length = body.readUInt32LE(at);
    at += 4;
    if (at + length > body.length) throw new Error('a frame is shorter than its blobs say');
    blobs.push(new Uint8Array(body.buffer, body.byteOffset + at, length));
    at += length;
  }
  if (at !== body.length) throw new Error('a frame is longer than its message and blobs');
  return { message, blobs };
}

/** What a channel tells its owner. */
export interface ChannelEvents {
  frame(frame: Frame): void;
  /** The other end went away (or the channel was closed). */
  close(): void;
  /** A frame that couldn't be read: the channel closes. */
  bad(error: unknown): void;
}

/** One end of a worker connection, whatever carries it: a local socket or a remote worker's WebSocket. */
export interface Channel {
  readonly kind: 'local' | 'remote';
  /** Where the other end is (a remote worker's address, as the hub's front saw it). */
  readonly address?: string | undefined;
  send(message: unknown, blobs?: readonly Uint8Array[]): Promise<boolean>;
  close(): void;
  readonly closed: boolean;
}

/** A channel over a local socket (a named pipe or Unix socket). */
export function socketChannel(socket: Socket, events: ChannelEvents): Channel {
  const reader = new FrameReader((frame) => { events.frame(frame); });
  socket.on('data', (chunk: Buffer) => {
    try {
      reader.push(chunk);
    } catch (error) {
      events.bad(error);
      socket.destroy();
    }
  });
  socket.on('error', () => { /* the other end went away mid-write; `close` follows */ });
  socket.on('close', () => { events.close(); });
  return {
    kind: 'local',
    send: (message, blobs = []) => writeFrame(socket, message, blobs),
    close: () => { socket.destroy(); },
    get closed() { return socket.destroyed; },
  };
}

/** A channel over a WebSocket: each binary message is one whole frame. */
export function wsChannel(ws: WebSocket, kind: 'local' | 'remote', address: string | undefined, events: ChannelEvents): Channel {
  const reader = new FrameReader((frame) => { events.frame(frame); });
  ws.on('message', (data: Buffer | ArrayBuffer | Buffer[], binary: boolean) => {
    try {
      if (!binary) throw new Error('a worker frame must be binary');
      reader.push(Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data));
    } catch (error) {
      events.bad(error);
      ws.terminate();
    }
  });
  ws.on('error', () => { /* `close` follows */ });
  ws.on('close', () => { events.close(); });
  return {
    kind, address,
    send: (message, blobs = []) => new Promise((resolve) => {
      if (ws.readyState !== ws.OPEN) { resolve(false); return; }
      let frame: Buffer;
      try {
        frame = Buffer.concat(encodeFrame(message, blobs));
      } catch {
        resolve(false);
        return;
      }
      ws.send(frame, { binary: true }, (error) => { resolve(!(error instanceof Error)); });
    }),
    close: () => { ws.terminate(); },
    get closed() { return ws.readyState === ws.CLOSED || ws.readyState === ws.CLOSING; },
  };
}
