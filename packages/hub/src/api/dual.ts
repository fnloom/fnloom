/**
 * One port, both protocols: a small TCP server peeks at the first byte of each connection (a TLS hello starts 0x16)
 * and hands it to the plain HTTP server or the HTTPS one, so `http://` links keep working while `https://` (and `wss://`
 * for the live socket) works on the same port. HTTPS follows its source: switched on or off without a restart (read for
 * each new TLS connection), and the certificate looked at again at most once a minute (or on `refresh`), so a renewed
 * or remade one is used without a restart. A TLS connection while HTTPS is off is dropped.
 *
 * Ported from the `dualServer` of hitloop (https://github.com/ClickerMonkey/hitloop) (`src/hub/tls.ts`), with a `setup` hook so the hub routes WebSocket upgrades on
 * both sides.
 */
import { createServer as createHttpServer, type RequestListener, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { timingSafeEqual } from 'node:crypto';
import { createServer as createNetServer, Socket, type Server as NetServer } from 'node:net';
import type { KeyPair } from './tls.ts';

/** Where HTTPS's switch and certificate come from. */
export interface TlsSource {
  /** Answer HTTPS now? Read on each new TLS connection, so switching needs no restart. */
  enabled(): boolean;
  /** The key and certificate (made, or made again, as needed); undefined when there is none to use. */
  material(): KeyPair | undefined;
}

/** The two sides and the port they share. */
export interface DualServer {
  /** The server to listen with. */
  readonly server: NetServer;
  /** Plain HTTP. */
  readonly http: HttpServer;
  /** The HTTPS side, once a TLS connection came while HTTPS was on. */
  https(): HttpsServer | undefined;
  /** Look at the certificate again on the next TLS connection (an address changed). */
  refresh(): void;
  /** Close every open connection on both sides. */
  closeAllConnections(): void;
}

/** How often the certificate is looked at again. */
const RECHECK = 60_000;

/** How long a new connection may wait to send its first byte (after it, the http or https server's own timeouts apply). */
export const FIRST_BYTE_TIMEOUT = 10_000;

/** The end of a PROXY protocol line. */
const CRLF = Buffer.from([13, 10]);
/** The longest PROXY protocol v1 line (the spec's limit, with its CRLF). */
const PROXY_LINE_MAX = 107;
/** The line after it that proves the front door sent it (`FNLOOM-KEY <the launcher's key>`), and its longest. */
const KEY_PREFIX = 'FNLOOM-KEY ';
const KEY_LINE_MAX = 300;

/** Whether a key line carries this key (in constant time). */
function keyMatches(line: string, key: string): boolean {
  if (!line.startsWith(KEY_PREFIX)) return false;
  const got = Buffer.from(line.slice(KEY_PREFIX.length), 'utf8');
  const want = Buffer.from(key, 'utf8');
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Whether an address is this computer's own (only the launcher's front door, on this computer, may name a client). */
export function isLoopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/**
 * The client a PROXY protocol v1 line names (`PROXY TCP4 <src> <dst> <srcport> <dstport>`), or undefined for a line
 * that isn't one (`PROXY UNKNOWN` names nobody).
 */
export function parseProxyLine(line: string): { readonly address: string; readonly port: number } | undefined {
  const parts = line.trim().split(' ');
  if (parts[0] !== 'PROXY' || (parts[1] !== 'TCP4' && parts[1] !== 'TCP6') || parts.length !== 6) return undefined;
  const address = parts[2] ?? '';
  const port = Number(parts[4]);
  if (address === '' || !Number.isInteger(port) || port < 0 || port > 65_535) return undefined;
  return { address, port };
}

/** Make a socket say it comes from the client a front door named (what `remoteAddress` and the limits read). */
function nameClient(socket: Socket, client: { readonly address: string; readonly port: number }): void {
  Object.defineProperty(socket, 'remoteAddress', { value: client.address, configurable: true });
  Object.defineProperty(socket, 'remotePort', { value: client.port, configurable: true });
}

/** What the dual server can be told beyond its handler. */
export interface DualOptions {
  /**
   * Connections from this computer start with a PROXY protocol v1 line (`fnloom start`'s front door): it is read, taken
   * off, and its client becomes the socket's address. A connection from elsewhere is never read this way.
   */
  readonly proxyHeader?: boolean;
  /**
   * The launcher's key (`FNLOOM_PROXY_KEY`): the front door sends it on the line after each PROXY line, and only a line
   * with it names a client, so another program on this computer can't pose as any address it likes. Without one, PROXY
   * lines are taken off but name nobody (the connection stays this computer's).
   */
  readonly proxyKey?: string;
}

/** A server answering HTTP and HTTPS on one port; `setup` runs on each side when it is made (to route upgrades). */
export function dualServer(handler: RequestListener, tls: TlsSource | undefined, setup: (server: HttpServer | HttpsServer) => void = () => undefined, clock: () => number = Date.now, options: DualOptions = {}): DualServer {
  const plain = createHttpServer(handler);
  setup(plain);
  /** The client each wrapped connection's PROXY line named, for its TLS socket. */
  const named = new WeakMap<Socket, { readonly address: string; readonly port: number }>();
  const secureSetup = (server: HttpsServer): void => {
    setup(server);
    // a TLS socket reads its peer from the connection it wraps: it says the same client
    server.on('secureConnection', (tlsSocket: Socket) => {
      const parent: unknown = Reflect.get(tlsSocket, '_parent');
      const client = parent instanceof Socket ? named.get(parent) : undefined;
      if (client !== undefined) nameClient(tlsSocket, client);
    });
  };
  let secure: HttpsServer | undefined;
  let cert = '';
  let checked = Number.NEGATIVE_INFINITY;
  const secureSide = (): HttpsServer | undefined => {
    if (tls?.enabled() !== true) { return undefined; }
    if (secure !== undefined && clock() - checked < RECHECK) { return secure; }
    try {
      const material = tls.material();
      checked = clock();
      if (material === undefined) { return secure; }
      if (secure === undefined) {
        secure = createHttpsServer({ key: material.key, cert: material.cert }, handler);
        secureSetup(secure);
      } else if (material.cert !== cert) {
        secure.setSecureContext({ key: material.key, cert: material.cert });
      }
      cert = material.cert;
    } catch {
      // keep the old certificate, if there is one
    }
    return secure;
  };
  const sockets = new Set<Socket>();
  const front = createNetServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => { sockets.delete(socket); });
    socket.on('error', () => { socket.destroy(); });
    // until its first byte a connection belongs to neither server, so neither's timeouts apply: close a silent one
    socket.setTimeout(FIRST_BYTE_TIMEOUT, () => { socket.destroy(); });
    const route = (first: Buffer): void => {
      socket.setTimeout(0);
      socket.pause();
      socket.unshift(first);
      const side = first[0] === 0x16 ? secureSide() : plain;
      if (side === undefined) { socket.destroy(); return; }
      side.emit('connection', socket);
      process.nextTick(() => { socket.resume(); });
    };
    if (options.proxyHeader !== true || !isLoopback(socket.remoteAddress)) {
      socket.once('data', route);
      return;
    }
    // the front door's PROXY line first (it may come in pieces), then its key line, then the connection as the client sent it
    const key = options.proxyKey ?? '';
    let head = Buffer.alloc(0);
    const read = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const start = head.subarray(0, 6).toString('latin1');
      // a connection made straight to this port (a health check) has no PROXY line: it goes on as it came
      if (!(start.length < 6 ? 'PROXY '.startsWith(start) : start === 'PROXY ')) { socket.off('data', read); route(head); return; }
      const end = head.indexOf(CRLF);
      if (end < 0) {
        if (head.length > PROXY_LINE_MAX) socket.destroy();
        return;
      }
      const second = key === '' ? end : head.indexOf(CRLF, end + 2);
      if (second < 0) {
        if (head.length > PROXY_LINE_MAX + KEY_LINE_MAX) socket.destroy();
        return;
      }
      socket.off('data', read);
      const client = parseProxyLine(head.subarray(0, end).toString('latin1'));
      if (client === undefined && !head.subarray(0, end).toString('latin1').startsWith('PROXY UNKNOWN')) { socket.destroy(); return; }
      // a line without the launcher's key came from some other program here: it names nobody, and it is refused
      if (key !== '' && !keyMatches(head.subarray(end + 2, second).toString('latin1'), key)) { socket.destroy(); return; }
      if (client !== undefined && key !== '') {
        nameClient(socket, client);
        named.set(socket, client);
      }
      const rest = head.subarray(second + 2);
      if (rest.length > 0) route(rest);
      else socket.once('data', route);
    };
    socket.on('data', read);
  });
  front.on('close', () => {
    plain.close();
    secure?.close();
  });
  return {
    server: front,
    http: plain,
    https: () => secure,
    refresh: () => { checked = Number.NEGATIVE_INFINITY; },
    closeAllConnections: () => {
      plain.closeAllConnections();
      secure?.closeAllConnections();
      // connections that never sent a byte belong to neither side yet
      for (const socket of sockets) { socket.destroy(); }
    },
  };
}
