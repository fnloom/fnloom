/**
 * The system's end of the link: one WebSocket to the hub carrying calls both ways. The system calls `hubLinkSpec`
 * through a typed ayepi client and serves `systemLinkSpec` back over the same socket (ayepi peers). The socket is a
 * `LinkSocket` from a `LinkTransport`, so tests run the whole link in memory.
 */
import { ApiError, client, wsTransport, type AnySpec, type ApiClient, type ClientWs, type Serves, type WsState } from '@ayepi/core';
import WebSocket from 'ws';
import { dropUnknownKeys, fitLinkBody, hubLinkSpec, LINK_V1_HUB_BODY_KEYS, refusedUnknownKey, systemLinkSpec, type HubLinkSpec, type LinkLimits } from '@fnloom/core';

/** The typed hub, as a system calls it. */
export type HubLink = ApiClient<HubLinkSpec>;

/** How the runtime's parts reach the hub: they wait for a welcomed link, across reconnects. */
export interface HubAccess {
  /** The hub once the link is up and the hub has welcomed this system. Rejects when `signal` aborts or the system stops. */
  ready(signal?: AbortSignal): Promise<HubLink>;
  /** The hub right now, or `undefined` while there is no welcomed link. */
  now(): HubLink | undefined;
  /** The frame and chunk limits the hub set (defaults until the first welcome). */
  limits(): LinkLimits;
  /** The features the hub named in its last welcome (`Welcome.features`; none before one). Absent: none known. */
  features?(): readonly string[];
}

/** A reconnecting socket to the hub. */
export interface LinkSocket extends ClientWs {
  readonly state: WsState;
  /** Open now (it also opens on the first send). */
  connect(): void;
  /** Close for good; no more reconnects. */
  close(): void;
  onState(listener: (state: WsState) => void): () => void;
}

/** Opens link sockets. `WsLinkTransport` is the real one; tests use an in-memory one. */
export interface LinkTransport {
  open(url: string): LinkSocket;
}

/** Reconnect and heartbeat tuning for the WebSocket transport. Milliseconds. */
export interface WsLinkTuning {
  heartbeat: number;
  heartbeatTimeout: number;
  backoff: number;
  backoffMax: number;
}

/** A real WebSocket (the `ws` package's) with reconnect (exponential backoff with jitter) and a heartbeat. */
export class WsLinkTransport implements LinkTransport {
  readonly #tuning: WsLinkTuning;

  constructor(tuning: WsLinkTuning) {
    this.#tuning = tuning;
  }

  open(url: string): LinkSocket {
    return wsTransport(url, {
      WebSocket,
      whileDisconnected: 'fail',
      backoff: { initial: this.#tuning.backoff, max: this.#tuning.backoffMax, factor: 2, jitter: true },
      heartbeat: { interval: this.#tuning.heartbeat, timeout: this.#tuning.heartbeatTimeout },
    });
  }
}

/** The path the hub serves its system link on. */
export const LINK_PATH = '/link';

/**
 * The link URL for a hub address as a person gives it: the hub's own page (`http://hub:4300`, `https://hub`) becomes
 * its link (`ws://hub:4300/link`, `wss://hub/link`), and a `ws(s)` URL with no path gets `/link`. A `ws(s)` URL with a
 * path is kept as it is. Throws for a URL that isn't http(s) or ws(s).
 */
export function linkUrl(hub: string): string {
  const parsed = new URL(hub);
  const secure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  if (!secure && parsed.protocol !== 'http:' && parsed.protocol !== 'ws:') throw new Error(`The hub URL ${hub} must start with http(s):// or ws(s)://`);
  const web = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  parsed.protocol = secure ? 'wss:' : 'ws:';
  if (web || parsed.pathname === '' || parsed.pathname === '/') parsed.pathname = LINK_PATH;
  parsed.hash = '';
  return parsed.toString();
}

/** The HTTP base of a link URL (`ws://hub:4300/link` → `http://hub:4300`), for the client's HTTP side. */
export function httpBase(url: string): string {
  const parsed = new URL(url);
  parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
  return parsed.origin;
}

/**
 * The typed hub client over a socket, serving `serve` (the system's `systemLinkSpec` server) back on it. What it
 * serves takes calls with top-level keys it doesn't know (`tolerantServes`), and what it sends fits the hub's link
 * protocol (`protocolHub`): link protocol 2.
 */
export function hubClient(url: string, socket: LinkSocket, serve: Serves): HubLink {
  return protocolHub(client<HubLinkSpec>({ baseUrl: httpBase(url), manifest: hubLinkSpec, ws: socket, serve: tolerantServes(serve), prefer: 'ws', validate: hubLinkSpec }));
}

/**
 * `serve` taking a call from the hub whose body has top-level keys it doesn't know: they are dropped before the call
 * is checked, as its schemas drop unknown keys deeper in (`dropUnknownKeys`). Without this a hub sending a field added
 * after this SDK was built would break every call to it. The hub sends protocol-1 systems only the keys they know.
 */
export function tolerantServes(serve: Serves, served: AnySpec = systemLinkSpec): Serves {
  const fit = dropUnknownKeys(served);
  return { ws: { open: (send, req) => serve.ws.open(send, req), message: (conn, raw) => serve.ws.message(conn, fit(raw)), close: (conn) => { serve.ws.close(conn); } } };
}

/**
 * The hub client fitted to the hub's link protocol. A hub of 0.11 or older (protocol 1) refuses a call with a top-level
 * key it doesn't know, so:
 * - until the hub has said its protocol (each `hello` starts again), a call it refuses for such a key goes once more
 *   with only the keys protocol 1 has (`LINK_V1_HUB_BODY_KEYS`), and the hub is taken as protocol 1 from then on;
 * - once `prove` is answered, the welcome's `protocol` says (absent: 1). From protocol 2 on every call goes whole; on
 *   protocol 1 each carries only the keys that protocol has, and an endpoint the hub doesn't have is refused here.
 */
export function protocolHub(hub: HubLink): HubLink {
  let protocol: number | undefined;
  const learn = (name: string, answer: unknown): unknown => {
    if (name === 'prove' && typeof answer === 'object' && answer !== null) {
      const said = 'protocol' in answer ? answer.protocol : undefined;
      protocol = typeof said === 'number' ? said : 1;
    }
    return answer;
  };
  return new Proxy(hub, {
    get: (target, key, receiver): unknown => {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') { return value; }
      if (key !== 'call') { return value.bind(target); }
      const fitted = (at: number, name: string, args: unknown[]): unknown => {
        const fit = fitLinkBody(at, name, args[0], LINK_V1_HUB_BODY_KEYS);
        if (fit === undefined) { return Promise.reject(new ApiError(404, 'NOT_FOUND', `the hub speaks link protocol ${String(at)}, which has no "${name}"; update the hub`)); }
        const sent: unknown = Reflect.apply(value, target, [name, fit.data, ...args.slice(1)]);
        return sent instanceof Promise ? sent.then((answer: unknown) => learn(name, answer)) : sent;
      };
      return (name: string, ...args: unknown[]): unknown => {
        if (name === 'hello') { protocol = undefined; }
        if (protocol !== undefined) { return fitted(protocol, name, args); }
        const sent: unknown = Reflect.apply(value, target, [name, ...args]);
        if (!(sent instanceof Promise)) { return sent; }
        return sent.then((answer: unknown) => learn(name, answer), (error: unknown) => {
          if (!refusedUnknownKey(error)) { throw error; }
          protocol = 1;
          return fitted(1, name, args);
        });
      };
    },
  });
}
