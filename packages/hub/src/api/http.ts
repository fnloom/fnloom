/**
 * The hub's one port. HTTP: `/api/*` is the web API (its ayepi server, with the prefix taken off), `/_files` the
 * presigned files, `/docs/*` the API docs when on, `/healthz` and `/readyz` the health checks, `/mcp/*` the hub MCPs
 * (Streamable HTTP, JSON or SSE from one path), `/clients/*` systems' client builds, and everything else the built
 * web app. WebSocket: `/ws` for browsers and `/link` for systems, each
 * on its own ayepi server, routed by `@ayepi/node`'s `routeUpgrades`. A browser socket is closed shortly before its
 * access token expires (`closeAt`), so the browser reconnects with the fresh token it holds by then.
 *
 * The port answers http and https both (`dualServer`): https, and wss for the sockets, follow `tls` (the hub's switch
 * and certificate), so turning it on or off, or a new certificate, needs no restart.
 *
 * Answers go compressed (brotli or gzip) when the browser takes it (`compress.ts`): the API's JSON as it goes out, the
 * web app's files from the copies compressed when it was built. A browser socket goes compressed too (`permessage-deflate`,
 * which every browser offers, with the window kept from frame to frame): a chat's stream of small token frames goes out
 * at about a tenth of its size, for about 100 KiB of compressor per open window. The systems' link is compressed the
 * same way only for a system on another computer (`isRemoteLink`): one on the hub's own computer stays plain, where
 * compressing would cost CPU and save nothing.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { Server as NetServer } from 'node:net';
import type { AnySpec, Server, WsConn } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import { createRequestListener, routeUpgrades, upgradeHandler, type UpgradeHandler } from '@ayepi/node';
import { parseUiVersion, UI_OUTDATED, UI_VERSION_HEADER, uiVerdict, uiVersionHeader, type HubUiInfo, type UiVerdict } from '@fnloom/core';
import { compressing } from './compress.ts';
import { dualServer, isLoopback, type DualServer, type TlsSource } from './dual.ts';
import { secureFileResponse, secureResponse, type FileRoute } from './serve.ts';
import { COMPAT_ADAPTERS, compatAdapter, type CompatAdapters, type EndpointAdapter } from './web/compat/index.ts';

/** The prefix of the web API's HTTP paths. */
export const API_PREFIX = '/api';
/** The browser socket's path. */
export const WS_PATH = '/ws';
/** The system link's path. */
export const LINK_PATH = '/link';
/** The presigned file transfers (`@ayepi/files` mounted on the web API's server). */
export const FILES_PATH = '/_files';
/** Where hub MCPs are served (`/mcp/<slug>`). */
export const MCP_PATH = '/mcp';
/** The API docs' prefix, when docs are on. */
const DOCS_PREFIX = '/docs/';

/** Whether the web API's server answers a path as it is (no `/api` prefix to take off). */
const passesThrough = (path: string): boolean => path === FILES_PATH || path.startsWith(DOCS_PREFIX);

/** Liveness and readiness, from the lifecycle. */
export interface Health {
  live(): boolean;
  ready(): boolean;
  /**
   * The readiness gate an update checks before it sends people to this hub (`/readyz?handover=1`): each item and
   * whether it passes. Absent: the plain readiness.
   */
  gate?(): Promise<{ readonly ready: boolean; readonly items: ReadonlyArray<{ readonly id: string; readonly ok: boolean; readonly detail?: string }> }>;
}

/** What the front serves. */
export interface HttpFrontOptions {
  readonly web: Server<AnySpec>;
  readonly link: Server<AnySpec>;
  /** The hub MCPs' web-standard handler (`McpEndpoints.handle`). */
  readonly mcp: { fetch(request: Request): Promise<Response> };
  /** File routes tried in order for requests no server takes. */
  readonly files: readonly FileRoute[];
  /** More socket routes by path (remote workers' `/workers`), beside the browser's and the systems'. */
  readonly upgrades?: Readonly<Record<string, UpgradeHandler>>;
  /** Told when each HTTP request is answered (telemetry): its method, path, status and how long it took, in ms. */
  readonly observe?: (request: { readonly method: string; readonly path: string; readonly status: number; readonly ms: number }) => void;
  readonly health: Health;
  /** WebSocket ping interval. */
  readonly heartbeat: number;
  /** When a browser socket's access token expires (ms since the epoch); undefined for no or a bad token. */
  readonly tokenExpiry: (token: string) => number | undefined;
  /** Close a browser socket this long before its token expires. */
  readonly tokenMargin: number;
  /** The largest message a browser socket, and a system link, may send (bytes); a bigger one closes the socket. */
  readonly maxMessage: { readonly browser: number; readonly link: number };
  /** Which `/link` upgrades to take, and a way to close one of its sockets (`LinkGate`). */
  readonly linkGate?: { admit(req: Request): Promise<boolean>; bind(close: (conn: WsConn, code: number, reason: string) => void): void };
  /** HTTPS on the same port: its switch and certificate (none: http only). */
  readonly tls?: TlsSource;
  readonly clock: () => number;
  readonly log: Logger;
  /**
   * The version handshake with the web app (core's `uiVerdict`): every `/api` answer says which hub this is
   * (`x-fnloom-hub`), and a window whose web API generation the hub no longer accepts gets `409 ui-outdated` (and its
   * socket is refused) instead of half-working. Absent: no handshake.
   */
  readonly ui?: HubUiInfo;
  /** Connections from this computer start with the front door's PROXY line (`FNLOOM_PROXY_HEADER`). */
  readonly proxyHeader?: boolean;
  /** The front door's key, on the line after each PROXY line (`FNLOOM_PROXY_KEY`): only a line with it names a client. */
  readonly proxyKey?: string;
  /** How requests from an app of an older API generation are translated (default: the hub's own, `web/compat`). */
  readonly compat?: CompatAdapters;
}

/** The first value of a header. */
function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Whether a link upgrade comes from a system on another computer: its connection is not from this computer's own
 * address (`remoteAddress` is the client a front door's PROXY line named), or a proxy on this computer passed it on
 * (`X-Forwarded-For` / `Forwarded`). Only what the link is compressed with depends on it.
 */
export function isRemoteLink(req: Pick<IncomingMessage, 'headers'> & { readonly socket: { readonly remoteAddress?: string | undefined } }): boolean {
  return !isLoopback(req.socket.remoteAddress) || req.headers['x-forwarded-for'] !== undefined || req.headers.forwarded !== undefined;
}

/** The header every `/api` answer carries: `<version>;<apiEpoch>;<build>` of the hub. */
export const HUB_VERSION_HEADER = 'x-fnloom-hub';
/** The header saying what a window should do when it isn't the hub's own build: `reload-offered` or `reload-needed`. */
export const UI_VERDICT_HEADER = 'x-fnloom-ui-verdict';

/** The verdict for a request: from its header, or for a socket its `ui` query parameter. */
export function requestVerdict(ui: HubUiInfo, header: string | string[] | null | undefined): UiVerdict {
  return uiVerdict(parseUiVersion(Array.isArray(header) ? header[0] : header), ui);
}

/** The HTTP and WebSocket front. */
export class HttpFront {
  readonly #o: HttpFrontOptions;
  readonly #dual: DualServer;
  readonly #server: NetServer;
  readonly #web: (req: IncomingMessage, res: ServerResponse) => void;
  /** The web API with no compression: files (`/_files`, the docs), and answers a compatibility adapter rewrites. */
  readonly #webPlain: (req: IncomingMessage, res: ServerResponse) => void;
  readonly #mcp: (req: IncomingMessage, res: ServerResponse) => void;
  readonly #sockets: readonly UpgradeHandler[];
  /** The systems' link: plain for a system on this computer, compressed for one on another. */
  readonly #link: UpgradeHandler;
  /** Draining for an update: not ready, and every response ends its connection (so the next goes to the new hub). */
  #draining = false;

  constructor(options: HttpFrontOptions) {
    this.#o = options;
    // the API's JSON goes compressed when the browser takes it (`compress.ts`)
    this.#web = createRequestListener(compressing(options.web));
    this.#webPlain = createRequestListener(options.web);
    this.#mcp = createRequestListener(options.mcp);
    const ui = options.ui;
    const browser = upgradeHandler(options.web, {
      heartbeat: options.heartbeat, clock: options.clock, closeAt: (req) => this.#closeAt(req), maxPayload: options.maxMessage.browser,
      perMessageDeflate: true, // @ayepi/node 0.11.1+
      // a window from an app this hub no longer speaks to reloads instead of opening a socket it would misread
      ...(ui === undefined ? {} : { admit: (req: Request) => Promise.resolve(requestVerdict(ui, new URL(req.url).searchParams.get('ui')) !== 'reload-needed') }),
    });
    const gate = options.linkGate;
    const linkOptions = { heartbeat: options.heartbeat, maxPayload: options.maxMessage.link, ...(gate === undefined ? {} : { admit: (req: Request) => gate.admit(req) }) };
    const localLinks = upgradeHandler(options.link, linkOptions);
    const remoteLinks = upgradeHandler(options.link, { ...linkOptions, perMessageDeflate: true });
    const systems: UpgradeHandler = {
      sockets: localLinks.sockets,
      upgrade: (req, socket, head) => { (isRemoteLink(req) ? remoteLinks : localLinks).upgrade(req, socket, head); },
      close: (conn, code, reason) => { localLinks.close(conn, code, reason); remoteLinks.close(conn, code, reason); },
    };
    this.#link = systems;
    gate?.bind((conn, code, reason) => { systems.close(conn, code, reason); });
    this.#sockets = [browser, localLinks, remoteLinks, ...Object.values(options.upgrades ?? {})];
    this.#dual = dualServer((req, res) => { this.#observed(req, res); void this.#request(req, res); }, options.tls, (side) => {
      routeUpgrades(side, { ...options.upgrades, [WS_PATH]: browser, [LINK_PATH]: systems });
    }, options.clock, { proxyHeader: options.proxyHeader === true, proxyKey: options.proxyKey ?? '' });
    this.#server = this.#dual.server;
  }

  /** Start listening; resolves with the real port. */
  listen(port: number, host: string): Promise<number> {
    return new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(port, host, () => {
        this.#server.off('error', reject);
        const address = this.#server.address();
        resolve(typeof address === 'object' && address !== null ? address.port : port);
      });
    });
  }

  /** Look at the certificate again on the next https connection (an address of this computer changed). */
  refreshTls(): void {
    this.#dual.refresh();
  }

  /** Close one browser socket from the server side (the browser connects again); a no-op for one already closed. */
  closeBrowser(conn: WsConn, code: number, reason: string): void {
    this.#sockets[0]?.close(conn, code, reason);
  }

  /** Whether this hub is draining for an update. */
  get draining(): boolean {
    return this.#draining;
  }

  /**
   * Drain for an update (or stop draining, when it is called off): `/readyz` answers not ready, and every response
   * closes its connection, so a client's next request opens a new one, which the front door sends to the new hub.
   */
  setDraining(draining: boolean): void {
    this.#draining = draining;
  }

  /** Close every browser socket from the server side, with a code and reason (the app reconnects). */
  closeBrowsers(code: number, reason: string): number {
    const browser = this.#sockets[0];
    if (browser === undefined) return 0;
    let closed = 0;
    for (const client of browser.sockets.clients) { client.close(code, reason); closed += 1; }
    return closed;
  }

  /** Close one system link from the server side (the system reconnects). */
  closeLink(conn: WsConn, code: number, reason: string): void {
    this.#link.close(conn, code, reason);
  }

  /** How many browser sockets are open. */
  browserCount(): number {
    return this.#sockets[0]?.sockets.clients.size ?? 0;
  }

  /** Stop taking new connections; open ones carry on. */
  stopAccepting(): void {
    this.#server.close();
  }

  /** Close every socket and the server. */
  async close(): Promise<void> {
    for (const { sockets } of this.#sockets) {
      for (const client of sockets.clients) { client.terminate(); }
      await new Promise<void>((resolve) => { sockets.close(() => { resolve(); }); });
    }
    this.#dual.closeAllConnections();
    await new Promise<void>((resolve) => {
      if (!this.#server.listening) { resolve(); return; }
      this.#server.close(() => { resolve(); });
    });
  }

  /** Tell `observe` about the request once its response is finished. */
  #observed(req: IncomingMessage, res: ServerResponse): void {
    const observe = this.#o.observe;
    if (observe === undefined) return;
    const started = performance.now();
    const method = req.method ?? 'GET';
    const path = new URL(req.url ?? '/', 'http://hub').pathname;
    res.once('finish', () => { observe({ method, path, status: res.statusCode, ms: performance.now() - started }); });
  }

  async #request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://hub');
    const path = url.pathname;
    secureResponse(res);
    if (this.#draining) res.setHeader('connection', 'close');
    try {
      if (path === '/readyz' && url.searchParams.get('handover') === '1' && this.#o.health.gate !== undefined) {
        const gate = await this.#o.health.gate();
        const ok = gate.ready && !this.#draining && this.#o.health.ready();
        res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ ok, items: gate.items }));
        return;
      }
      if (path === '/healthz' || path === '/readyz') {
        const ok = path === '/healthz' ? this.#o.health.live() : this.#o.health.ready() && !this.#draining;
        res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ ok }));
        return;
      }
      if (path === API_PREFIX || path.startsWith(`${API_PREFIX}/`)) {
        const ui = this.#o.ui;
        if (ui !== undefined) {
          res.setHeader(HUB_VERSION_HEADER, uiVersionHeader(ui));
          const verdict = requestVerdict(ui, req.headers[UI_VERSION_HEADER]);
          if (verdict === 'reload-offered' || verdict === 'reload-needed') res.setHeader(UI_VERDICT_HEADER, verdict);
          if (verdict === 'reload-needed') {
            res.writeHead(409, { 'content-type': 'application/json', 'cache-control': 'no-store' })
              .end(JSON.stringify({ error: { code: UI_OUTDATED, message: 'This window is from an older version of fnloom. Reload it to keep going.' } }));
            return;
          }
        }
        req.url = `${path.slice(API_PREFIX.length) || '/'}${url.search}`;
        // a window from the version before, on an endpoint that changed since: its request and answer are translated
        const adapter = compatAdapter(this.#o.compat ?? COMPAT_ADAPTERS, parseUiVersion(firstHeader(req.headers[UI_VERSION_HEADER]))?.apiEpoch, path.slice(API_PREFIX.length) || '/');
        if (adapter !== undefined) { await this.#adapted(adapter, req, res); return; }
        this.#web(req, res);
        return;
      }
      if (path === MCP_PATH || path.startsWith(`${MCP_PATH}/`)) {
        this.#mcp(req, res);
        return;
      }
      if (passesThrough(path)) {
        if (path === FILES_PATH) { secureFileResponse(res); }
        // files go as they are: a download keeps its length, and a range of one stays a range of those bytes
        this.#webPlain(req, res);
        return;
      }
      for (const route of this.#o.files) {
        if (await route.serve(req, res, path)) { return; }
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
    } catch (error) {
      this.#o.log.error('http.failed', { path }, error);
      if (!res.headersSent) { res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }); }
      res.end();
    }
  }

  /** Serve one request through a compatibility adapter: its JSON body read into today's shape, the answer written back. */
  async #adapted(adapter: EndpointAdapter, req: IncomingMessage, res: ServerResponse): Promise<void> {
    let forward: IncomingMessage = req;
    if (adapter.request !== undefined) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(String(chunk)));
      const text = Buffer.concat(chunks).toString('utf8');
      const bytes = Buffer.from(text === '' ? '' : JSON.stringify(adapter.request(JSON.parse(text))), 'utf8');
      const body = Readable.from(bytes.length === 0 ? [] : [bytes]);
      // the same request, with the translated body (what the web API's adapter reads of it)
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a body stream dressed as the request it replaces: the web API's adapter reads only these fields
      forward = Object.assign(body, {
        headers: { ...req.headers, 'content-length': String(bytes.length) }, rawHeaders: [], method: req.method, url: req.url, socket: req.socket,
        httpVersion: req.httpVersion, httpVersionMajor: req.httpVersionMajor, httpVersionMinor: req.httpVersionMinor, complete: true, aborted: false,
      }) as unknown as IncomingMessage;
    }
    if (adapter.response !== undefined) {
      const translate = (body: unknown): unknown => adapter.response?.(body);
      const chunks: Buffer[] = [];
      const write = res.write.bind(res);
      const end = res.end.bind(res);
      const writeHead = res.writeHead.bind(res);
      // the head waits for the translated answer (its length changes)
      res.writeHead = ((status: number, ...rest: unknown[]) => {
        res.statusCode = status;
        const headers = rest.find((one) => typeof one === 'object' && one !== null);
        if (Array.isArray(headers)) {
          for (let i = 0; i + 1 < headers.length; i += 2) res.setHeader(String(headers[i]), String(headers[i + 1]));
        } else if (headers !== undefined) {
          for (const [name, value] of Object.entries(headers)) if (value !== undefined) res.setHeader(name, Array.isArray(value) ? value.map(String) : String(value));
        }
        return res;
      });
      const keep = (chunk: unknown): void => { if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') { if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk)); else if (typeof chunk === 'string') chunks.push(Buffer.from(chunk)); } };
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Node's overloaded write, kept until the answer is translated
      res.write = ((chunk: unknown) => { keep(chunk); return true; }) as typeof res.write;
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Node's overloaded end: the whole answer, translated, goes out here
      res.end = ((chunk?: unknown) => {
        keep(chunk);
        const text = Buffer.concat(chunks).toString('utf8');
        let out = text;
        try { if (text !== '' && /json/.test(String(res.getHeader('content-type') ?? ''))) out = JSON.stringify(translate(JSON.parse(text))); } catch { out = text; }
        res.writeHead = writeHead;
        if (!res.headersSent) { res.removeHeader('transfer-encoding'); res.setHeader('content-length', Buffer.byteLength(out)); }
        write(out);
        return end();
      }) as typeof res.end;
    }
    this.#webPlain(forward, res);
  }

  /**
   * When a browser socket closes: a little before the access token it opened with expires; at once when that token has
   * already expired (or isn't the hub's), so the browser reconnects with the one it refreshes; never without one.
   */
  #closeAt(req: Request): number | undefined {
    const token = new URL(req.url).searchParams.get('access_token');
    if (token === null || token === '') { return undefined; }
    const expiry = this.#o.tokenExpiry(token);
    return expiry === undefined ? this.#o.clock() : expiry - this.#o.tokenMargin;
  }
}
