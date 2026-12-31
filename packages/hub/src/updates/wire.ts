/**
 * The update control channel's transport: one JSON line per request and per answer over a local socket (a Unix socket
 * the owner alone may open, mode 0600) or a Windows named pipe (its name is random per process; the token is what
 * guards it). Never on the web port.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlRequest, ControlResponse, type ControlRequestInput, type Json } from '@fnloom/core';

/** A new control address for a process on this data: a named pipe on Windows, a socket in `<data>/run` elsewhere. */
export function controlAddress(data: string, name: string, platform: NodeJS.Platform = process.platform): string {
  const id = `${name}-${randomBytes(6).toString('hex')}`;
  if (platform === 'win32') return `\\\\.\\pipe\\fnloom-${id}`;
  const dir = join(data, 'run');
  const path = join(dir, `${id}.sock`);
  // socket paths are short (104 bytes on macOS): a long data path uses the temp folder
  return path.length < 100 ? path : join(tmpdir(), `fnloom-${id}.sock`);
}

/** Who sent a request on the cluster control port: the common name of the client certificate the authority signed. */
export interface ControlPeer {
  readonly name: string;
}

/** Answers one request (`peer`: on the cluster control port, who sent it). */
export type ControlHandler = (request: ControlRequest, peer?: ControlPeer) => Promise<ControlResponse>;

/** Serve the control channel at an address; resolves once it listens. */
export async function serveControl(address: string, handle: ControlHandler): Promise<{ readonly address: string; close(): Promise<void> }> {
  const unix = !address.startsWith('\\\\');
  if (unix) {
    mkdirSync(join(address, '..'), { recursive: true });
    if (existsSync(address)) rmSync(address, { force: true });
  }
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 4_000_000) { socket.destroy(); return; }
      let at = buffer.indexOf('\n');
      while (at >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        at = buffer.indexOf('\n');
        if (line.trim() === '') continue;
        void answer(line).then((response) => { if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`); });
      }
    });
  });
  const answer = async (line: string): Promise<ControlResponse> => {
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { return { id: '', ok: false, error: { code: 'BAD_REQUEST', message: 'not JSON' } }; }
    const parsed = ControlRequest.safeParse(raw);
    const id = typeof raw === 'object' && raw !== null && 'id' in raw && typeof raw.id === 'string' ? raw.id : '';
    if (!parsed.success) return { id, ok: false, error: { code: 'BAD_REQUEST', message: parsed.error.issues.map((i) => i.message).join('; ') } };
    try {
      return await handle(parsed.data);
    } catch (error) {
      return { id, ok: false, error: { code: 'FAILED', message: error instanceof Error ? error.message : String(error) } };
    }
  };
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, () => { server.off('error', reject); resolve(); });
  });
  if (unix) chmodSync(address, 0o600);
  return {
    address,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => { resolve(); });
      if (unix) rmSync(address, { force: true });
    }),
  };
}

/** Thrown when an endpoint refuses or fails a command. */
export class ControlError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** The longest answer line a client reads before it gives up on the endpoint (as the servers bound a request). */
const MAX_ANSWER = 4_000_000;

/**
 * Send one request on a socket once it is `ready` (`connect`, or `secureConnect` over TLS) and read the one answer
 * line, for both clients. Every way it can go settles the call once, never throws out of a socket listener: an answer
 * that is not JSON or not a control response is `BAD_ANSWER`, an endpoint that goes away first `UNREACHABLE`, and
 * no answer in time `TIMEOUT`.
 */
function askOver(socket: Socket, ready: 'connect' | 'secureConnect', request: ControlRequestInput, timeout: number): Promise<Json> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const done = (error: Error | undefined, value?: Json): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.end();
      if (error === undefined) resolve(value ?? null); else reject(error);
    };
    const timer = setTimeout(() => { done(new ControlError('TIMEOUT', `no answer to ${request.command}`)); socket.destroy(); }, timeout);
    // read as text by the socket's decoder, so a character split across two chunks stays whole
    socket.setEncoding('utf8');
    socket.on(ready, () => { socket.write(`${JSON.stringify(request)}\n`); });
    socket.on('error', (error: Error) => { done(new ControlError('UNREACHABLE', error.message)); });
    socket.on('close', () => { done(new ControlError('UNREACHABLE', `the endpoint closed the connection without answering ${request.command}`)); });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const at = buffer.indexOf('\n');
      if (at < 0) {
        if (buffer.length > MAX_ANSWER) { done(new ControlError('BAD_ANSWER', 'the endpoint\'s answer is too long')); socket.destroy(); }
        return;
      }
      let raw: unknown;
      try { raw = JSON.parse(buffer.slice(0, at)); } catch { done(new ControlError('BAD_ANSWER', 'the endpoint answered something that is not JSON')); return; }
      const parsed = ControlResponse.safeParse(raw);
      if (!parsed.success) { done(new ControlError('BAD_ANSWER', 'the endpoint answered something else')); return; }
      if (parsed.data.ok) done(undefined, parsed.data.result);
      else done(new ControlError(parsed.data.error.code, parsed.data.error.message));
    });
  });
}

/**
 * Open the socket and ask over it; a socket that can't even be opened (no address, a bad port) is `UNREACHABLE` too,
 * a rejection rather than a throw, so a caller's `.then(…, …)` always hears of it.
 */
function askOn(open: () => Socket, ready: 'connect' | 'secureConnect', request: ControlRequestInput, timeout: number): Promise<Json> {
  let socket: Socket;
  try { socket = open(); } catch (error) { return Promise.reject(new ControlError('UNREACHABLE', error instanceof Error ? error.message : String(error))); }
  return askOver(socket, ready, request, timeout);
}

/** Send one request and wait for its answer. */
export function callControl(address: string, request: ControlRequestInput, timeout = 60_000): Promise<Json> {
  if (address === '') return Promise.reject(new ControlError('UNREACHABLE', `no control endpoint to send ${request.command} to`));
  return askOn(() => createConnection(address), 'connect', request, timeout);
}

/** The certificates of the control port in a cluster: this side's certificate and key, and the authority both trust. */
export interface ControlTls {
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
}

/**
 * Serve the control channel on a TCP port with mutual TLS (a cluster's control port, never the web port): only a
 * client with a certificate the authority signed may connect. `handle` is told who connected (the client
 * certificate's common name), so it answers each update Job only what that Job needs.
 */
export async function serveControlTls(options: { readonly port: number; readonly host: string; readonly tls: ControlTls }, handle: ControlHandler): Promise<{ readonly address: string; close(): Promise<void> }> {
  const { createServer: createTlsServer } = await import('node:tls');
  const sockets = new Set<Socket>();
  const server = createTlsServer({ cert: options.tls.cert, key: options.tls.key, ca: options.tls.ca, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    const subject: unknown = socket.getPeerCertificate().subject;
    const cn: unknown = typeof subject === 'object' && subject !== null ? Reflect.get(subject, 'CN') : undefined;
    const peer: ControlPeer = { name: typeof cn === 'string' ? cn : '' };
    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 4_000_000) { socket.destroy(); return; }
      let at = buffer.indexOf('\n');
      while (at >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        at = buffer.indexOf('\n');
        if (line.trim() === '') continue;
        let raw: unknown;
        try { raw = JSON.parse(line); } catch { raw = undefined; }
        const parsed = ControlRequest.safeParse(raw);
        const reply = parsed.success
          ? handle(parsed.data, peer).catch((error: unknown): ControlResponse => ({ id: parsed.data.id, ok: false, error: { code: 'FAILED', message: error instanceof Error ? error.message : String(error) } }))
          : Promise.resolve<ControlResponse>({ id: '', ok: false, error: { code: 'BAD_REQUEST', message: 'not a control request' } });
        void reply.then((response) => { if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`); });
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => { server.off('error', reject); resolve(); });
  });
  const bound = server.address();
  const port = typeof bound === 'object' && bound !== null ? bound.port : options.port;
  return {
    address: `${options.host}:${String(port)}`,
    close: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => { resolve(); }); }),
  };
}

/** Send one request over the control port with this side's certificate (`host:port`), and wait for its answer. */
export async function callControlTls(address: string, tls: ControlTls, request: ControlRequestInput, timeout = 60_000): Promise<Json> {
  const { connect } = await import('node:tls');
  const at = address.lastIndexOf(':');
  const host = address.slice(0, at);
  const port = Number(address.slice(at + 1));
  return askOn(() => connect({ host, port, cert: tls.cert, key: tls.key, ca: tls.ca, servername: host, minVersion: 'TLSv1.3' }), 'secureConnect', request, timeout);
}
