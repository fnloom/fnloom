/**
 * The one ayepi client for the hub's web API: over the browser's WebSocket for calls and live events, and HTTP for the
 * sign-in calls made before there is a token. Components never import this; callers live in `api/*.ts` and reactive
 * state in `state/*.ts`, which receive the callers they use, so tests hand them fakes.
 */
import { client, wsTransport, type ApiClient, type WsTransport } from '@ayepi/core/client';
import type { CallArgs, CallReturn, Caller } from '@ayepi/core';
import { UI_VERSION_HEADER, type HubWebSpec } from '@fnloom/core';
import { UI_HEADER_VALUE } from './ui-version.ts';
import { manifest } from './manifest.gen.ts';
import { movingWebSocket, type Moving } from '../updates/moving.ts';
import { freshWebSocket } from './fresh-token.ts';

/** The typed web API client: the hub's web API (`hubWebSpec`). */
export type Hub = ApiClient<HubWebSpec>;
/** The name of a web API endpoint. */
export type Endpoint = keyof HubWebSpec['endpoints'];
/** A caller of one endpoint: `call` typed from the spec, plus `cancel`, `invalidate` and `pending`. */
export type CallerOf<K extends Endpoint> = Caller<HubWebSpec['endpoints'][K]>;
/** What endpoint `K` answers, from its schema in `hubWebSpec`: a state shape never restates it by hand. */
export type ResponseOf<K extends Endpoint> = Awaited<CallReturn<HubWebSpec['endpoints'][K]>>;
/** What endpoint `K` takes, from its schema in `hubWebSpec`. */
export type BodyOf<K extends Endpoint> = NonNullable<CallArgs<HubWebSpec['endpoints'][K]>[0]>;
/** The client's live online/offline state. */
export type Connection = Hub['connection'];

/** Where the hub is, and how to find the current access token. */
export interface HubOptions {
  /** The page's origin; the API is at `/api` and the socket at `/ws` (Vite proxies both in dev). */
  readonly origin: string;
  /** The access token, or '' when signed out. Read again for every HTTP call and every socket connect. */
  readonly token: () => string;
  /**
   * The hub refused a call made with the access token (401): the sign-in ended there (its tokens expired, or the hub
   * forgot them). Calls made before sign-in (no token) don't count. Resolves whether the tab is signed in again (it
   * refreshed); if so, the socket reconnects with the new token and ayepi sends the call once more (over HTTP or the
   * socket), so the page never sees that refusal.
   */
  readonly unauthorized?: () => Promise<boolean>;
  /**
   * Asked just before the socket connects (the first time, and on every reconnect: after the tab slept, the network
   * came back, the hub restarted): undefined when the access token is fresh, so it connects at once, or a refresh to
   * wait for first. The hub refuses a socket opened with an expired token, and the browser sees only a close, so the
   * calls waiting on it would fail as if the hub were out of reach (`freshWebSocket`).
   */
  readonly beforeConnect?: () => Promise<unknown> | undefined;
  /** The hub closed the socket because it moved (a rolling update, `updates/moving.ts`). */
  readonly onMoving?: (moving: Moving) => void;
}

/** Socket settings: queue calls while reconnecting, check the line every 30s, back off up to 15s between tries. */
const SOCKET = { whileDisconnected: 'queue', heartbeat: { interval: 30_000, timeout: 10_000 }, backoff: { initial: 500, max: 15_000 } } as const;

/** Sign in again; on success reopen the socket at once so it carries the new token before ayepi retries the call. */
export async function recoverAndReconnect(recover: () => Promise<boolean>, socket: Pick<WsTransport, 'reconnect'>): Promise<boolean> {
  const signedIn = await recover();
  if (signedIn) { socket.reconnect(); }
  return signedIn;
}

/**
 * Make the client and its socket. The socket connects on the first call or subscription that needs it. `tokenless` is
 * a second client, over HTTP, that never sends the access token nor recovers from a 401: the refresh goes through it,
 * so the expired token isn't sent beside the refresh token, and a refused refresh is an answer rather than another
 * recovery waiting on itself.
 */
export function createHub(options: HubOptions): { hub: Hub; socket: WsTransport; tokenless: Hub } {
  const address = (): string => {
    const token = options.token();
    // the version handshake rides the socket's address (a browser can't set a socket's headers)
    const ui = `ui=${encodeURIComponent(UI_HEADER_VALUE)}`;
    return `${options.origin.replace(/^http/, 'ws')}/ws?${token === '' ? ui : `access_token=${encodeURIComponent(token)}&${ui}`}`;
  };
  // a socket closed because its hub moved says so (the window reconnects at once, and reloads when it must)
  const base = typeof WebSocket === 'undefined' ? undefined : options.onMoving === undefined ? WebSocket : movingWebSocket(WebSocket, options.onMoving);
  // the socket connects with a fresh token: a due one is refreshed first
  const fresh = base === undefined || options.beforeConnect === undefined ? base : freshWebSocket(base, address, options.beforeConnect);
  const socket = wsTransport(address, { ...SOCKET, ...(fresh === undefined ? {} : { WebSocket: fresh }) });
  const refused = options.unauthorized;
  const hub = client<HubWebSpec>({
    baseUrl: `${options.origin}/api`,
    manifest,
    headers: () => {
      const token = options.token();
      const ui = { [UI_VERSION_HEADER]: UI_HEADER_VALUE };
      return token === '' ? ui : { ...ui, authorization: `Bearer ${token}` };
    },
    ws: socket,
    prefer: 'ws',
    ...(refused === undefined ? {} : { unauthorized: () => recoverAndReconnect(refused, socket) }),
  });
  const tokenless = client<HubWebSpec>({ baseUrl: `${options.origin}/api`, manifest, headers: () => ({ [UI_VERSION_HEADER]: UI_HEADER_VALUE }) });
  return { hub, socket, tokenless };
}
