/**
 * The socket opens with a fresh access token. A token that expired while the app was closed (or the tab slept) would
 * otherwise go out in the socket's address; the hub refuses that upgrade, the browser sees only a close, and every
 * call waiting on the socket fails as if the hub were out of reach ("Can't reach the hub"), until a Retry after the
 * refresh. So:
 *
 * - `freshWebSocket` asks before each connect whether the token is due, and when it is, waits for the refresh (shared
 *   with the refresh timer and a refused call's, `SessionKeeper.fresh`) and connects with the new token. A fresh token
 *   connects at once, with no extra call.
 * - `withStartupRetry` is the backstop while the app starts: a call that fails because the socket never opened is
 *   tried once more after a refresh attempt and the socket opening. Only before the socket first opened, and only once,
 *   so a hub that is really down still says so.
 */
import { ApiError } from '@ayepi/core';
import type { WebSocketCtor, WebSocketLike, WsMessageEvent, WsTransport } from '@ayepi/core/client';
import type { Hub } from './client.ts';

/** The longest the socket waits for a refresh before it connects anyway (the refresh gives up on its own later). */
export const FRESH_WAIT = 10_000;

/** The longest a call that failed at startup waits for the socket to open before it is tried again anyway. */
export const STARTUP_WAIT = 5_000;

/** The socket's events, handed on from the real socket. */
type SocketEvent = 'open' | 'message' | 'close' | 'error';
type Listener = (event: WsMessageEvent) => void;

/**
 * A WebSocket class (for `wsTransport`'s `WebSocket` option) that connects with a fresh token: `beforeConnect` says,
 * just before each connect, whether to connect at once (undefined) or wait for a refresh first (a promise). After a
 * wait (at most `wait`) it connects at `address()` read again, which carries the new token; closed while waiting, it
 * never connects. Either way it hands the real socket's events on.
 */
export function freshWebSocket(Base: WebSocketCtor, address: () => string, beforeConnect: () => Promise<unknown> | undefined, wait = FRESH_WAIT): WebSocketCtor {
  return class FreshWebSocket implements WebSocketLike {
    readonly #listeners = new Map<SocketEvent, Set<Listener>>();
    #real: WebSocketLike | undefined;
    #closed = false;

    constructor(url: string, protocols?: string | string[]) {
      const refreshing = beforeConnect();
      if (refreshing === undefined) {
        this.#attach(new Base(url, protocols));
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, wait); });
      void Promise.race([refreshing.catch(() => undefined), late]).then(() => {
        clearTimeout(timer);
        if (this.#closed) { return; }
        try {
          this.#attach(new Base(address(), protocols));
        } catch {
          // as a socket that couldn't connect: the transport tries again after its backoff
          this.#emit('error', {});
        }
      });
    }

    addEventListener(type: SocketEvent, listener: Listener): void {
      let set = this.#listeners.get(type);
      if (set === undefined) { set = new Set(); this.#listeners.set(type, set); }
      set.add(listener);
    }

    send(data: string): void {
      if (this.#real === undefined) { throw new Error('the socket is not open yet'); }
      this.#real.send(data);
    }

    close(code?: number, reason?: string): void {
      if (this.#closed) { return; }
      this.#closed = true;
      if (this.#real !== undefined) { this.#real.close(code, reason); return; }
      queueMicrotask(() => { this.#emit('close', {}); });
    }

    #attach(real: WebSocketLike): void {
      this.#real = real;
      real.addEventListener('open', (event) => { this.#emit('open', event); });
      real.addEventListener('message', (event) => { this.#emit('message', event); });
      real.addEventListener('close', (event) => { this.#emit('close', event); });
      real.addEventListener('error', (event) => { this.#emit('error', event); });
    }

    #emit(type: SocketEvent, event: WsMessageEvent): void {
      for (const listener of [...(this.#listeners.get(type) ?? [])]) { listener(event); }
    }
  };
}

/** What `withStartupRetry` needs to know about the app starting. */
export interface Startup {
  /** Whether the app is still starting: its socket hasn't opened yet. */
  starting(): boolean;
  /** Get ready to try a failed call again: a refresh attempt, then the socket opening (bounded). */
  ready(): Promise<unknown>;
}

/** Whether a call failed without an answer: the socket (or the network) never carried it. */
function unanswered(error: unknown): boolean {
  return error instanceof ApiError && error.status === 0 && error.code === 'DISCONNECTED';
}

/** Resolves when `socket` is open, or after `ms`. */
export function whenOpen(socket: Pick<WsTransport, 'state' | 'onState'>, ms: number): Promise<void> {
  if (socket.state === 'open') { return Promise.resolve(); }
  return new Promise((resolve) => {
    const done = (): void => { clearTimeout(timer); stop(); resolve(); };
    const timer = setTimeout(done, ms);
    const stop = socket.onState((state) => { if (state === 'open') { done(); } });
  });
}

/**
 * The app starting on `socket`: it is starting until the socket first opens. A failed call gets ready by asking for
 * a fresh token (`refresh`, nothing when the token is fresh) and waiting up to `wait` for the socket to open.
 */
export function socketStartup(socket: Pick<WsTransport, 'state' | 'onState'>, refresh: () => Promise<unknown>, wait = STARTUP_WAIT): Startup {
  let opened = socket.state === 'open';
  if (!opened) {
    const stop = socket.onState((state) => { if (state === 'open' && !opened) { opened = true; queueMicrotask(() => { stop(); }); } });
  }
  return {
    starting: () => !opened,
    ready: async () => {
      await refresh().catch(() => undefined);
      await whenOpen(socket, wait);
    },
  };
}

/**
 * The client with every caller trying a call once more when it was made while the app was starting and failed with
 * no answer (the socket couldn't connect): after `startup.ready()`. Any other failure, a second one, or a call made
 * after the socket first opened goes to the page as it is.
 */
export function withStartupRetry(hub: Hub, startup: Startup): Hub {
  const caller: Hub['caller'] = (name, options) => {
    const inner = hub.caller(name, options);
    const original: unknown = Reflect.get(inner, 'call');
    if (typeof original !== 'function') { return inner; }
    const send = (args: unknown[]): unknown => { const result: unknown = Reflect.apply(original, inner, args); return result; };
    const call = (...args: unknown[]): unknown => {
      const starting = startup.starting();
      const first = send(args);
      if (!starting || !(first instanceof Promise)) { return first; }
      return first.catch(async (error: unknown) => {
        if (!unanswered(error)) { throw error; }
        await startup.ready();
        return send(args);
      });
    };
    // the caller as it is (`cancel`, `invalidate`, `pending`), with `call` trying once more
    return new Proxy(inner, { get: (target, prop): unknown => { const value: unknown = Reflect.get(target, prop); return prop === 'call' ? call : value; } });
  };
  return { ...hub, caller };
}
