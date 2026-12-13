/**
 * The connected systems, on ayepi peers. Every `/link` socket gets a `Peer<SystemLinkSpec>` (the hub's typed caller
 * of what the system serves) from the `Peers` registry handed to the hub link server. A socket becomes an instance's
 * connection once the handshake proves its key; until then it has no session and the `linkSession` guard refuses
 * everything but the handshake. A system may have many instances connected at once (a fleet); a newer connection of
 * the same instance replaces the older one, and leaves the other instances alone.
 */
import { ApiError, peers, type AnySpec, type Peer, type Peers, type Server, type WsConn } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import { LINK_TOLERANT_PROTOCOL, MAIN_INSTANCE, dropUnknownKeys, fitLinkBody, hubLinkSpec, instanceLabel, systemLinkSpec, type InstanceName, type InstanceRef, type LinkSession, type StopReason, type SystemLinkSpec, type SystemName } from '@fnloom/core';
import type { ConnectionChange, LinkService, SystemConnection } from './index.ts';
import { messageOf } from '../catalog/scope.ts';

/**
 * Holds one call to an instance before it goes (its store isn't ready yet: `stores/service.ts`); resolves when it may
 * go, rejects when it is refused. Endpoints it doesn't hold resolve at once.
 */
export type CallHold = (ref: InstanceRef, endpoint: string) => Promise<void>;

/**
 * A connection's peer, with each call first passing `hold`. Only calls that answer once are held; a streaming call
 * (`providerChat`) goes at once.
 */
export function heldPeer(peer: Peer<SystemLinkSpec>, ref: InstanceRef, hold: () => CallHold | undefined): Peer<SystemLinkSpec> {
  return {
    get conn() { return peer.conn; },
    get open() { return peer.open; },
    get signal() { return peer.signal; },
    on: peer.on,
    call: (name, ...args) => {
      const held = hold();
      if (held === undefined || name === 'providerChat') { return peer.call(name, ...args); }
      const after = async (): Promise<unknown> => {
        await held(ref, name);
        const answer: unknown = await peer.call(name, ...args);
        return answer;
      };
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- every held endpoint answers once, so its call is a promise of the same answer, after the hold
      return after() as ReturnType<typeof peer.call<typeof name>>;
    },
  };
}

/**
 * A connection's peer for a system that speaks link `protocol`: from protocol 2 on, the peer itself; for protocol 1
 * (a system built with `@fnloom/sdk` 0.11 or older, which refuses a key it doesn't know), each call carries only the
 * keys that protocol has (`fitLinkBody`), and an endpoint added since is refused here as the system would refuse it.
 */
export function protocolPeer(peer: Peer<SystemLinkSpec>, protocol: number): Peer<SystemLinkSpec> {
  if (protocol >= LINK_TOLERANT_PROTOCOL) return peer;
  return {
    get conn() { return peer.conn; },
    get open() { return peer.open; },
    get signal() { return peer.signal; },
    on: peer.on,
    call: (name, ...args) => {
      const fitted = fitLinkBody(protocol, name, args[0]);
      if (fitted === undefined) {
        const refused = (): Promise<unknown> => Promise.reject(new ApiError(404, 'NOT_FOUND', `this system speaks link protocol ${String(protocol)}, which has no "${name}"; rebuild it with a newer @fnloom/sdk`));
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the endpoints protocol 1 lacks all answer once, so a refusal stands for the answer
        return refused() as ReturnType<typeof peer.call<typeof name>>;
      }
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the same call with fewer top-level keys, each of which the endpoint's body already allows
      return peer.call(name, ...([fitted.data, ...args.slice(1)] as typeof args));
    },
  };
}

/**
 * The hub link server as the systems' sockets reach it: a call whose body has top-level keys its endpoint doesn't take
 * loses them first (`dropUnknownKeys` over `served`), so a field a newer SDK sends can't break this hub (link protocol
 * 2). Only its socket side differs.
 */
export function tolerantLinkServer(app: Server<AnySpec>, served: AnySpec = hubLinkSpec): Server<AnySpec> {
  const fit = dropUnknownKeys(served);
  const ws: Server<AnySpec>['ws'] = {
    open: (send, req) => app.ws.open(send, req),
    message: (conn, raw) => app.ws.message(conn, fit(raw)),
    close: (conn) => { app.ws.close(conn); },
  };
  return new Proxy(app, { get: (target, key): unknown => (key === 'ws' ? ws : Reflect.get(target, key, target)) });
}

/** The link service over a `Peers` registry. */
export class PeerLinkService implements LinkService {
  /** The registry to pass to the hub link server as `peers`. */
  readonly peers: Peers<SystemLinkSpec>;
  readonly #log: Logger;
  readonly #clock: () => number;
  readonly #sessions = new Map<WsConn, LinkSession>();
  /** Connections by `system@instance`. */
  readonly #connections = new Map<string, SystemConnection>();
  readonly #listeners = new Set<(change: ConnectionChange) => void>();
  /** Holds calls to an instance whose store isn't ready (set once the stores are built). */
  #hold: CallHold | undefined;

  constructor(options: { log: Logger; clock: () => number; peers?: Peers<SystemLinkSpec> }) {
    this.#log = options.log;
    this.#clock = options.clock;
    this.peers = options.peers ?? peers(systemLinkSpec);
    this.peers.onClose((peer) => { this.#closed(peer.conn); });
  }

  /** The session of a socket that finished the handshake. */
  session(conn: WsConn): LinkSession | undefined {
    return this.#sessions.get(conn);
  }

  /** The peer of an open socket (before or after the handshake). */
  peer(conn: WsConn): Peer<SystemLinkSpec> | undefined {
    return this.peers.get(conn);
  }

  /** Hold every connection's calls with `hold` from now on (the system stores: calls wait for a store to be ready). */
  holdWith(hold: CallHold): void {
    this.#hold = hold;
  }

  /** The handshake proved who is on `conn`: it is now that instance's connection, speaking link `protocol`. */
  establish(conn: WsConn, session: LinkSession, role?: 'worker', protocol: number = LINK_TOLERANT_PROTOCOL, features: readonly string[] = []): SystemConnection {
    const peer = heldPeer(protocolPeer(this.peers.of(conn), protocol), { system: session.system, instance: session.instance }, () => this.#hold);
    const key = instanceLabel(session);
    const previous = this.#connections.get(key);
    const fields = { system: session.system, instance: session.instance, boot: session.boot };
    const replaced = previous !== undefined && previous.peer.conn !== conn;
    if (replaced) {
      this.#sessions.delete(previous.peer.conn);
      this.#log.info('link.replaced', { ...fields, previous: previous.boot });
    }
    const connection: SystemConnection = { ...fields, connectedAt: this.#clock(), peer, signal: peer.signal, protocol, ...(role === undefined ? {} : { role }), ...(features.length === 0 ? {} : { features }) };
    this.#sessions.set(conn, session);
    this.#connections.set(key, connection);
    this.#log.info('link.connected', fields);
    this.#emit({ system: session.system, instance: session.instance, connected: true, ...(replaced ? { replaced: true } : {}) });
    return connection;
  }

  connection(system: SystemName, instance?: InstanceName): SystemConnection | undefined {
    if (instance !== undefined) { return this.#open(this.#connections.get(instanceLabel({ system, instance }))); }
    const all = this.connections(system);
    return all.find((c) => c.instance === MAIN_INSTANCE) ?? all[0];
  }

  connections(system: SystemName): readonly SystemConnection[] {
    return this.connected().filter((c) => c.system === system).sort((a, b) => a.connectedAt - b.connectedAt);
  }

  connected(): readonly SystemConnection[] {
    return [...this.#connections.values()].filter((c) => c.peer.open);
  }

  whenConnected(system: SystemName, signal?: AbortSignal, instance?: InstanceName): Promise<SystemConnection> {
    const now = this.connection(system, instance);
    if (now !== undefined) { return Promise.resolve(now); }
    const label = instance === undefined ? system : instanceLabel({ system, instance });
    const stopped = (): Error => (signal?.reason instanceof Error ? signal.reason : new Error(`stopped waiting for ${label}`));
    if (signal?.aborted === true) { return Promise.reject(stopped()); }
    return new Promise((resolve, reject) => {
      const aborted = (): void => {
        stop();
        reject(stopped());
      };
      const stop = this.onChange((change) => {
        const connection = change.connected && change.system === system ? this.connection(system, instance) : undefined;
        if (connection === undefined) { return; }
        stop();
        signal?.removeEventListener('abort', aborted);
        resolve(connection);
      });
      signal?.addEventListener('abort', aborted, { once: true });
    });
  }

  async stopAll(reason: StopReason, timeout: number): Promise<void> {
    await Promise.allSettled(this.connected().map(async (connection) => {
      try {
        await connection.peer.call('stop', { reason, timeout }, { signal: AbortSignal.timeout(timeout) });
      } catch (error) {
        this.#log.warn('link.stop.failed', { system: connection.system, instance: connection.instance, reason, error: messageOf(error) });
      }
    }));
  }

  onChange(listener: (change: ConnectionChange) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  #open(connection: SystemConnection | undefined): SystemConnection | undefined {
    return connection?.peer.open === true ? connection : undefined;
  }

  #closed(conn: WsConn): void {
    const session = this.#sessions.get(conn);
    this.#sessions.delete(conn);
    const key = session === undefined ? undefined : instanceLabel(session);
    if (session === undefined || key === undefined || this.#connections.get(key)?.peer.conn !== conn) { return; }
    this.#connections.delete(key);
    this.#log.info('link.disconnected', { system: session.system, instance: session.instance, boot: session.boot });
    this.#emit({ system: session.system, instance: session.instance, connected: false });
  }

  #emit(change: ConnectionChange): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(change);
      } catch (error) {
        this.#log.error('link.listener.failed', { system: change.system, instance: change.instance, error: messageOf(error) });
      }
    }
  }
}

/** The instance ref of a connection. */
export function refOf(connection: Pick<SystemConnection, 'system' | 'instance'>): InstanceRef {
  return { system: connection.system, instance: connection.instance };
}
