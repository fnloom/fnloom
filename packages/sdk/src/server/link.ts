/**
 * The system's end of the link: one WebSocket to the hub carrying calls both ways. The system calls `hubLinkSpec`
 * through a typed ayepi client and serves `systemLinkSpec` back over the same socket (ayepi peers). The socket is a
 * `LinkSocket` from a `LinkTransport`, so tests run the whole link in memory.
 */
import { client, wsTransport, type AnySpec, type ApiClient, type ClientWs, type Serves, type WsState } from '@ayepi/core';
import WebSocket from 'ws';
import { z } from 'zod';
import { hubLinkSpec, systemLinkSpec, type HubLinkSpec, type LinkLimits } from '@fnloom/core';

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
 * serves takes calls with top-level keys it doesn't know (`tolerantServes`): link protocol 2.
 */
export function hubClient(url: string, socket: LinkSocket, serve: Serves): HubLink {
  return client<HubLinkSpec>({ baseUrl: httpBase(url), manifest: hubLinkSpec, ws: socket, serve: tolerantServes(serve), prefer: 'ws', validate: hubLinkSpec });
}

/**
 * The top-level keys each endpoint of `served` takes, by its socket id; absent for one whose body is not an object (its
 * schema alone checks it).
 */
function keysByWs(served: AnySpec): ReadonlyMap<string, ReadonlySet<string>> {
  const keys = new Map<string, ReadonlySet<string>>();
  for (const [name, def] of Object.entries(served.endpoints)) {
    const { body, params, query, files, ws } = def.cfg;
    if (body !== undefined && !(body instanceof z.ZodObject)) continue;
    const shape = (schema: unknown): string[] => (schema instanceof z.ZodObject ? Object.keys(schema.shape) : []);
    keys.set(ws ?? name, new Set([...shape(body), ...shape(params), ...shape(query), ...Object.keys(files ?? {})]));
  }
  return keys;
}

/**
 * `serve` taking a call from the hub whose body has top-level keys it doesn't know: they are dropped before the call
 * is checked, as its schemas drop unknown keys deeper in. ayepi refuses such a call (`key "…" does not belong to this
 * endpoint`), so without this a hub sending a field added after this SDK was built would break every call to it.
 * That makes the SDK speak link protocol 2; the hub sends protocol-1 systems only the keys they know.
 */
export function tolerantServes(serve: Serves, served: AnySpec = systemLinkSpec): Serves {
  const keys = keysByWs(served);
  const fit = (raw: string): string => {
    let frame: unknown;
    try { frame = JSON.parse(raw); } catch { return raw; }
    if (typeof frame !== 'object' || frame === null || !('type' in frame) || typeof frame.type !== 'string' || 'method' in frame) return raw;
    const known = keys.get(frame.type);
    const data = 'data' in frame ? frame.data : undefined;
    if (known === undefined || typeof data !== 'object' || data === null || Array.isArray(data)) return raw;
    const entries = Object.entries(data);
    if (entries.every(([key]) => known.has(key))) return raw;
    return JSON.stringify({ ...frame, data: Object.fromEntries(entries.filter(([key]) => known.has(key))) });
  };
  return { ws: { open: (send, req) => serve.ws.open(send, req), message: (conn, raw) => serve.ws.message(conn, fit(raw)), close: (conn) => { serve.ws.close(conn); } } };
}
