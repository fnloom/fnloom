/**
 * What answers on the hub's port while no hub is behind it (the short stop of an update): a page load gets a small
 * "fnloom is updating" page that tries again by itself, any other request a `503` with `Retry-After` and
 * `x-fnloom-updating: <version>` (the app's reconnect and the service worker's offline page read it), and a WebSocket
 * upgrade is refused (the app's reconnect backoff handles it).
 *
 * - `respondUpdating(request, response, info)` answers one request; a front door that holds connections while no hub
 *   is ready can call it for the ones it gives up holding.
 * - `UpdatingServer` listens on the port with it, from the moment the old hub has stopped until the new hub is about to
 *   listen. The new hub asks for the port with one request (`HANDOFF_PATH`, carrying the token the launcher gave it in
 *   `FNLOOM_PORT_HANDOFF`): the server stops listening, answers, and the hub binds (`claimPort`, `packages/hub/src/updates/handoff.ts`).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { HANDOFF_HEADER, HANDOFF_PATH } from '../../packages/hub/src/updates/handoff.ts';

/** The header an "updating" answer carries: the version being installed. */
export const UPDATING_HEADER = 'x-fnloom-updating';

/** What the page and the answers say. */
export interface UpdatingInfo {
  /** The version being installed (empty when unknown). */
  readonly version: string;
  /** About how many seconds until it is back. */
  readonly seconds: number;
}

/** HTML-escape a little text. */
function escape(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);
}

/** The page a browser loading fnloom gets while it updates: plain, light and dark, and trying again by itself. */
export function updatingPage(info: UpdatingInfo): string {
  const what = info.version === '' ? 'fnloom is updating' : `fnloom is updating to ${escape(info.version)}`;
  const seconds = Math.max(5, Math.round(info.seconds));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Updating fnloom</title>
<style>
:root { color-scheme: light dark; --bg: #f7f7f5; --fg: #1d1d1b; --muted: #6b6b66; }
@media (prefers-color-scheme: dark) { :root { --bg: #161615; --fg: #ededea; --muted: #a3a39e; } }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
main { padding: 24px; max-width: 28rem; text-align: center; }
h1 { font-size: 1.25rem; margin: 0 0 8px; }
p { margin: 0; color: var(--muted); }
</style></head>
<body><main><h1>${what}</h1><p>It will be back in about ${String(seconds)} seconds. This page reloads by itself.</p></main>
<script>
(function () {
  var wait = 3000;
  function again() {
    fetch(location.href, { cache: 'no-store' }).then(function (r) {
      if (!r.headers.get('${UPDATING_HEADER}') && r.status < 500) { location.reload(); return; }
      setTimeout(again, wait);
    }, function () { setTimeout(again, wait); });
  }
  setTimeout(again, wait);
})();
</script></body></html>
`;
}

/** Whether a request is a page load (a browser navigating), not an API call. */
function isPageLoad(request: IncomingMessage): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  if (request.headers['sec-fetch-mode'] === 'navigate') return true;
  return (request.headers.accept ?? '').includes('text/html');
}

/** Answer one request while fnloom is updating. */
export function respondUpdating(request: IncomingMessage, response: ServerResponse, info: UpdatingInfo): void {
  const retry = String(Math.max(1, Math.round(info.seconds)));
  const headers = { 'retry-after': retry, [UPDATING_HEADER]: info.version === '' ? 'yes' : info.version, 'cache-control': 'no-store', connection: 'close' };
  if (isPageLoad(request)) {
    const body = updatingPage(info);
    response.writeHead(503, { ...headers, 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(body)) });
    response.end(request.method === 'HEAD' ? undefined : body);
    return;
  }
  const body = JSON.stringify({ code: 'updating', message: `fnloom is updating${info.version === '' ? '' : ` to ${info.version}`}; try again in ${retry} seconds.` });
  response.writeHead(503, { ...headers, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) });
  response.end(body);
}

/** Refuse a WebSocket upgrade while updating (the app reconnects with its backoff). */
export function refuseUpgrade(socket: Duplex, info: UpdatingInfo): void {
  socket.end(`HTTP/1.1 503 Service Unavailable\r\nRetry-After: ${String(Math.max(1, Math.round(info.seconds)))}\r\n${UPDATING_HEADER}: ${info.version === '' ? 'yes' : info.version}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** The "updating" answers on a port, until a new hub asks for it. */
export class UpdatingServer {
  readonly #server: Server;
  readonly #token: string;
  #info: UpdatingInfo;
  #closed: Promise<void> | undefined;

  constructor(info: UpdatingInfo, token: string) {
    this.#info = info;
    this.#token = token;
    this.#server = createServer((request, response) => {
      if (request.method === 'POST' && request.url === HANDOFF_PATH) {
        if (request.headers[HANDOFF_HEADER] !== this.#token) { response.writeHead(403, { connection: 'close' }).end(); return; }
        // it stops listening first (the port is free a moment later), then says so; open answers finish by themselves
        this.#server.close();
        this.#closed = Promise.resolve();
        setTimeout(() => { response.writeHead(200, { connection: 'close' }).end('free'); }, 50);
        return;
      }
      respondUpdating(request, response, this.#info);
    });
    this.#server.on('upgrade', (_request, socket) => { refuseUpgrade(socket, this.#info); });
  }

  /** Change what it says (the version, the estimate). */
  set info(info: UpdatingInfo) {
    this.#info = info;
  }

  /** The port it listens on (0 when it doesn't). */
  get port(): number {
    const address = this.#server.address();
    return typeof address === 'object' && address !== null ? address.port : 0;
  }

  /** Whether it is listening. */
  get listening(): boolean {
    return this.#server.listening;
  }

  /** Listen on the hub's port; false when it is taken (a hub still has it: nothing to answer for). */
  listen(port: number, host: string): Promise<boolean> {
    return new Promise((resolve) => {
      const failed = (): void => { resolve(false); };
      this.#server.once('error', failed);
      this.#server.listen(port, host, () => { this.#server.off('error', failed); resolve(true); });
    });
  }

  /** Stop listening (connections still open end after their answer). */
  close(): Promise<void> {
    this.#closed ??= new Promise((resolve) => {
      if (!this.#server.listening) { resolve(); return; }
      this.#server.close(() => { resolve(); });
      this.#server.closeIdleConnections();
    });
    return this.#closed;
  }
}
