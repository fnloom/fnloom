/**
 * The front door (`fnloom start`): the launcher owns the public port, and each hub listens on a private port on this
 * computer behind it. Every connection is forwarded as raw TCP (so https and wss on the port keep working, with the
 * hub's own certificate) to the hub new connections go to now, prefixed with a PROXY protocol v1 line that names the
 * client (the hub reads it with `FNLOOM_PROXY_HEADER`, for its per-address limits) and a line with the launcher's key
 * (`FNLOOM_PROXY_KEY`, kept in `<data>/run/proxy.key`): only a line with it names a client, so another program on this
 * computer can't pose as any address it likes.
 *
 * - **Switch**: one assignment. Connections already open stay where they are until that hub closes them; new ones go
 *   to the new hub. That is what lets an update start the new version beside the old one and move people over.
 * - **Hold**: while no hub is there to take connections (a short stop, or a switch being made), new connections wait,
 *   each up to `holdFor` (30 s). Past that a page load gets the "updating" page, an `/api` call `503` with
 *   `Retry-After` and `x-fnloom-updating`, and anything else (a socket, a TLS hello) is closed; each comes back by itself.
 *   At most `maxHeld` connections wait at once (more are turned away at once), and each keeps at most `maxHeldBytes` of
 *   what it sends while it waits (past that it isn't read until it is forwarded).
 * - **A hub that isn't there**: a connection the target refuses is held and tried again, so a hub that just died
 *   never loses a client, it only delays it until the launcher has switched back or started one.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, createServer, isIPv4, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { updatingPage } from './updating-page.ts';

/** What the front door is made with. */
export interface FrontDoorOptions {
  /** The public address and port. */
  readonly host: string;
  readonly port: number;
  readonly log: (event: string, fields?: Record<string, unknown>) => void;
  /** How long a held connection waits for a hub (ms, default 30 s). */
  readonly holdFor?: number;
  /** Send each hub a PROXY protocol line first (default true). */
  readonly proxyHeader?: boolean;
  /** The key sent on the line after each PROXY line (`loadProxyKey`); the hubs are started with it. */
  readonly proxyKey?: string;
  /** How many connections may wait at once (default 1000). */
  readonly maxHeld?: number;
  /** How much of what a waiting connection sends is kept (bytes, default 64 KiB); past it, it isn't read until forwarded. */
  readonly maxHeldBytes?: number;
  /** The page a page load gets while it updates (default: `updatingPage`). */
  readonly page?: (version: string) => string;
}

/** A connection waiting for a hub. */
interface Waiting {
  readonly socket: Socket;
  readonly since: number;
  readonly timer: NodeJS.Timeout;
  /** Bytes it sent while it waited (given to the hub first). */
  readonly sent: Buffer[];
  /** What gathers them (taken off once it is forwarded). */
  readonly collect: (chunk: Buffer) => void;
}

/** How many seconds a client is told to wait before it tries again. */
const RETRY_AFTER = 5;

/**
 * The launcher's PROXY key: made once per data folder (`<data>/run/proxy.key`, readable by its owner only) and kept, so
 * a launcher that starts again (and takes over the hubs the one before left running) sends the key they know.
 */
export function loadProxyKey(data: string): string {
  const file = join(data, 'run', 'proxy.key');
  if (existsSync(file)) {
    const kept = readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(kept)) return kept;
  }
  const key = randomBytes(32).toString('hex');
  mkdirSync(join(data, 'run'), { recursive: true });
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* not on every file system */ }
  return key;
}

/** The address and port a PROXY line names for a socket's two ends. */
export function proxyLine(socket: { readonly remoteAddress?: string | undefined; readonly remotePort?: number | undefined; readonly localAddress?: string | undefined; readonly localPort?: number | undefined }): string {
  const plain = (address: string | undefined): string => (address?.startsWith('::ffff:') === true && isIPv4(address.slice(7)) ? address.slice(7) : address ?? '');
  const source = plain(socket.remoteAddress);
  const target = plain(socket.localAddress);
  if (source === '' || target === '') return 'PROXY UNKNOWN\r\n';
  const family = isIPv4(source) && isIPv4(target) ? 'TCP4' : 'TCP6';
  return `PROXY ${family} ${source} ${target} ${String(socket.remotePort ?? 0)} ${String(socket.localPort ?? 0)}\r\n`;
}

/** The launcher's front door. */
export class FrontDoor {
  readonly #o: FrontDoorOptions;
  readonly #server: Server;
  #target: number | undefined;
  /** Why it holds (the version being started), or undefined when it doesn't. */
  #held: string | undefined;
  readonly #waiting = new Set<Waiting>();
  /** Open forwarded connections, by hub port. */
  readonly #open = new Map<number, Set<Socket>>();
  #closed = false;
  /** The hub port last found unreachable (said once). */
  #unreachable: number | undefined;
  /** Connections are being turned away because too many wait (said once). */
  #full = false;

  constructor(options: FrontDoorOptions) {
    this.#o = options;
    this.#server = createServer((socket) => { this.#accept(socket); });
  }

  /** Start listening on the public port; resolves with the real port. */
  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(this.#o.port, this.#o.host, () => {
        this.#server.off('error', reject);
        const address = this.#server.address();
        resolve(typeof address === 'object' && address !== null ? address.port : this.#o.port);
      });
    });
  }

  /** The hub port new connections go to now. */
  get target(): number | undefined {
    return this.#target;
  }

  /** Whether new connections are held. */
  get holding(): boolean {
    return this.#held !== undefined || this.#target === undefined;
  }

  /** Send new connections to another hub port (and any held ones, unless it holds); returns the one before. */
  switch(port: number): number | undefined {
    const before = this.#target;
    this.#target = port;
    this.#o.log('frontdoor.switch', { from: before ?? null, to: port });
    if (this.#held === undefined) this.#flush();
    return before;
  }

  /** Hold new connections (a short stop): they wait for `release` or a switch, each up to `holdFor`. */
  hold(version: string): void {
    this.#held = version;
    this.#o.log('frontdoor.hold', { version });
  }

  /** Stop holding: the connections that waited go to the target. */
  release(): void {
    this.#held = undefined;
    this.#o.log('frontdoor.release', {});
    this.#flush();
  }

  /** How many connections are open to each hub port, how many wait, and how many bytes the waiting ones sent are kept. */
  counts(): { readonly open: Readonly<Record<number, number>>; readonly waiting: number; readonly heldBytes: number } {
    const heldBytes = [...this.#waiting].reduce((n, waiting) => n + waiting.sent.reduce((m, chunk) => m + chunk.length, 0), 0);
    return { open: Object.fromEntries([...this.#open].map(([port, sockets]) => [port, sockets.size])), waiting: this.#waiting.size, heldBytes };
  }

  /** Stop taking connections; close the waiting and open ones. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const waiting of this.#waiting) { clearTimeout(waiting.timer); waiting.socket.destroy(); }
    this.#waiting.clear();
    for (const sockets of this.#open.values()) for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => { this.#server.close(() => { resolve(); }); });
  }

  #accept(socket: Socket): void {
    socket.on('error', () => { socket.destroy(); });
    socket.setNoDelay(true);
    if (this.holding) { this.#wait(socket, []); return; }
    this.#forward(socket, this.#target ?? 0, []);
  }

  #wait(socket: Socket, sent: Buffer[]): void {
    if (this.#closed) { socket.destroy(); return; }
    // too many waiting already: this one is turned away now (it comes back by itself)
    if (this.#waiting.size >= (this.#o.maxHeld ?? 1_000)) {
      if (!this.#full) { this.#full = true; this.#o.log('frontdoor.full', { waiting: this.#waiting.size }); }
      socket.destroy();
      return;
    }
    this.#full = false;
    socket.pause();
    const most = this.#o.maxHeldBytes ?? 65_536;
    let kept = sent.reduce((n, chunk) => n + chunk.length, 0);
    // past the most it keeps, it stops reading: the rest waits in the connection until it is forwarded
    const collect = (chunk: Buffer): void => { sent.push(chunk); kept += chunk.length; if (kept >= most) socket.pause(); };
    socket.on('data', collect);
    socket.resume();
    const timer = setTimeout(() => {
      this.#waiting.delete(waiting);
      socket.off('data', collect);
      this.#turnAway(socket, Buffer.concat(sent));
    }, this.#o.holdFor ?? 30_000);
    timer.unref();
    const waiting: Waiting = { socket, since: Date.now(), timer, sent, collect };
    socket.once('close', () => { clearTimeout(timer); this.#waiting.delete(waiting); });
    this.#waiting.add(waiting);
  }

  #flush(): void {
    const target = this.#target;
    if (target === undefined || this.#held !== undefined) return;
    for (const waiting of [...this.#waiting]) {
      this.#waiting.delete(waiting);
      clearTimeout(waiting.timer);
      waiting.socket.off('data', waiting.collect);
      if (waiting.socket.destroyed) continue;
      this.#forward(waiting.socket, target, waiting.sent);
    }
  }

  /** Forward a client to a hub port: the PROXY line, what it sent while it waited, then both ways. */
  #forward(socket: Socket, port: number, sent: readonly Buffer[]): void {
    socket.pause();
    const upstream = connect({ port, host: '127.0.0.1' });
    upstream.setNoDelay(true);
    let connected = false;
    upstream.once('connect', () => {
      connected = true;
      if (this.#unreachable === port) this.#unreachable = undefined;
      if (socket.destroyed) { upstream.destroy(); return; }
      const open = this.#open.get(port) ?? new Set<Socket>();
      open.add(socket);
      this.#open.set(port, open);
      socket.once('close', () => { open.delete(socket); upstream.destroy(); });
      upstream.once('close', () => { socket.destroy(); });
      if (this.#o.proxyHeader !== false) upstream.write(`${proxyLine(socket)}${this.#o.proxyKey === undefined ? '' : `FNLOOM-KEY ${this.#o.proxyKey}\r\n`}`);
      for (const chunk of sent) upstream.write(chunk);
      socket.pipe(upstream);
      upstream.pipe(socket);
      socket.resume();
    });
    upstream.on('error', () => {
      if (connected) { socket.destroy(); return; }
      // the hub isn't there (it just stopped, or hasn't started): wait for the next one, as a hold does
      upstream.destroy();
      if (socket.destroyed) return;
      // once per port it can't reach, not once per try
      if (this.#unreachable !== port) { this.#unreachable = port; this.#o.log('frontdoor.unreachable', { port }); }
      this.#wait(socket, [...sent]);
      setTimeout(() => { if (this.#target !== undefined && this.#held === undefined) this.#flush(); }, 250).unref();
    });
  }

  /** A connection that waited too long: an updating page, a 503 for the API, or closed. */
  #turnAway(socket: Socket, sent: Buffer): void {
    const version = this.#held ?? '';
    const head = sent.toString('latin1', 0, Math.min(sent.length, 2048));
    const http = /^[A-Z]+ \S+ HTTP\/1\.[01]\r\n/.exec(head);
    if (http === null || /\r\nupgrade:/i.test(head)) { socket.destroy(); return; }
    const path = head.split(' ')[1] ?? '/';
    const headers = [`Retry-After: ${String(RETRY_AFTER)}`, 'Cache-Control: no-store', 'Connection: close', `x-fnloom-updating: ${version}`];
    const reply = (status: string, type: string, body: string): void => {
      const bytes = Buffer.from(body, 'utf8');
      socket.end(`HTTP/1.1 ${status}\r\nContent-Type: ${type}\r\nContent-Length: ${String(bytes.length)}\r\n${headers.join('\r\n')}\r\n\r\n${body}`);
    };
    if (path.startsWith('/api') || path.startsWith('/mcp') || path === '/readyz' || path === '/healthz') {
      reply('503 Service Unavailable', 'application/json', JSON.stringify({ error: { code: 'UPDATING', message: version === '' ? 'fnloom is starting. Try again in a few seconds.' : `fnloom is updating to ${version}. Try again in a few seconds.` } }));
      return;
    }
    reply('503 Service Unavailable', 'text/html; charset=utf-8', (this.#o.page ?? updatingPage)(version));
  }
}
