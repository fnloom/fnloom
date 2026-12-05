/**
 * Remote workers: other machines that serve the hub's pools over the network (a desktop with a GPU serving a laptop's
 * hub, a spare machine, a cluster's worker pods). They connect to `/workers` on the hub's port (wss when the hub
 * answers https), are challenged, and prove who they are with one of:
 *
 * - a **one-time join token** an admin made under Admin › Workers, sent once with a key the worker made: the hub keeps
 *   the key, and from then on the worker signs each connection's challenge with it (the token is spent);
 * - a **reusable token** (an admin's, marked reusable, or one from `FNLOOM_WORKER_POOL_TOKENS`, which a cluster's
 *   worker pods are given from a Secret), sent on each connection over TLS.
 *
 * Tokens are kept only as their sha-256; a worker is held to the pool and labels its token names. Revoking a token or
 * removing a worker closes its connections at once. A worker can lease work, report progress, hand back results and
 * read the inputs its leases name: nothing else of the hub (no runs, chats, store, config or secrets).
 */
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { Logger } from '@ayepi/log';
import {
  ActorId, JoinedWorker, RemoteWorkerId, WORKER_REMOTES_OPTION, WorkerJoinToken, WorkerRemotes, WorkerTokenId, WorkerTokenInput,
  type JoinedWorkerView, type WorkerTokenMade, type WorkerTokenView,
} from '@fnloom/core';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HubStore } from '../store/index.ts';
import type { RemoteGate, RemoteIdentity, WorkerBroker } from './broker.ts';
import { wsChannel, type WorkerAuth } from './protocol.ts';

/** Who made the pool tokens from the hub's settings. */
const HUB_STANDIN = ActorId.parse('act_hub');

/** The path remote workers connect to. */
export const WORKERS_PATH = '/workers';

/** A token's sha-256, hex. */
export function tokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** A public key's fingerprint: sha-256 of its DER, hex, the first 16. */
export function keyFingerprint(key: string): string {
  return createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 16);
}

/** Pool tokens from `FNLOOM_WORKER_POOL_TOKENS` (`cpu=<token>,gpu=<token>`); a token under 32 characters is refused. */
export function parsePoolTokens(setting: string): Array<{ readonly pool: string; readonly hash: string }> {
  const out: Array<{ pool: string; hash: string }> = [];
  for (const part of setting.split(',').map((one) => one.trim()).filter((one) => one !== '')) {
    const at = part.indexOf('=');
    const pool = at < 0 ? '' : part.slice(0, at).trim();
    const token = at < 0 ? '' : part.slice(at + 1).trim();
    if (!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(pool) || token.length < 32) throw new Error(`FNLOOM_WORKER_POOL_TOKENS: each entry is pool=token, the token at least 32 characters (${pool === '' ? part.slice(0, 12) : pool})`);
    out.push({ pool, hash: tokenHash(token) });
  }
  return out;
}

/**
 * Pool tokens from a folder (`FNLOOM_WORKER_POOL_TOKENS_DIR`): one file per pool, named by the pool, holding its
 * token (a mounted Secret with a key per pool). Files that aren't a pool name, or hold a token under 32 characters,
 * are passed over.
 */
export function readPoolTokenDir(dir: string): Array<{ readonly pool: string; readonly hash: string }> {
  const out: Array<{ pool: string; hash: string }> = [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(name)) continue;
    try {
      const token = readFileSync(join(dir, name), 'utf8').trim();
      if (token.length >= 32) out.push({ pool: name, hash: tokenHash(token) });
    } catch {
      // a folder, or a file being replaced: passed over until the next read
    }
  }
  return out;
}

/** Whether two hex hashes are the same, in constant time. */
function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** Where the remote workers' tokens and keys are kept. */
export interface RemoteStore {
  load(): Promise<WorkerRemotes | undefined>;
  save(value: WorkerRemotes, by: ActorId, at: number): Promise<void>;
}

/** The remote workers' rows in the hub's options (the `workerRemotes` row). */
export function hubOptionsRemoteStore(store: Pick<HubStore, 'table'>): RemoteStore {
  return {
    load: async () => {
      const row = await store.table('hubOptions').get(WORKER_REMOTES_OPTION);
      return row?.key === WORKER_REMOTES_OPTION ? WorkerRemotes.parse(row.value) : undefined;
    },
    save: async (value, by, at) => { await store.table('hubOptions').put({ key: WORKER_REMOTES_OPTION, value, setBy: by, updatedAt: at }); },
  };
}

/** What the remote workers' keeper needs. */
export interface RemoteWorkersOptions {
  /** Where the tokens and joined workers are kept (the `workerRemotes` hub option). */
  readonly store: RemoteStore;
  readonly clock: () => number;
  readonly log: Pick<Logger, 'info' | 'warn'>;
  /** Pool tokens the hub was started with. */
  readonly poolTokens: ReadonlyArray<{ readonly pool: string; readonly hash: string }> | (() => ReadonlyArray<{ readonly pool: string; readonly hash: string }>);
  /** The hub's public address, for the command a join token comes with. */
  readonly hubUrl: string;
  /** The broker, to let go of revoked workers (set once it exists). */
  readonly broker?: () => WorkerBroker | undefined;
}

/** Keeps the join tokens and the workers that joined, and checks remote workers' proofs. */
export class RemoteWorkers implements RemoteGate {
  readonly #o: RemoteWorkersOptions;
  /** Identities connected now, with when last seen (not stored: the Workers page shows who is connected). */
  readonly #seen = new Map<string, number>();

  constructor(options: RemoteWorkersOptions) {
    this.#o = options;
  }

  async #load(): Promise<WorkerRemotes> {
    return (await this.#o.store.load()) ?? { tokens: [], workers: [] };
  }

  async #save(value: WorkerRemotes, by: ActorId): Promise<void> {
    await this.#o.store.save(value, by, this.#o.clock());
  }

  /** The pool tokens the hub was started with (or reads from its tokens folder). */
  #poolTokens(): ReadonlyArray<{ readonly pool: string; readonly hash: string }> {
    const tokens = this.#o.poolTokens;
    return typeof tokens === 'function' ? tokens() : tokens;
  }

  seen(identity: string): void {
    this.#seen.set(identity, this.#o.clock());
  }

  /** Check a worker's proof against the tokens and keys the hub knows. */
  async check(auth: WorkerAuth | undefined, nonce: string, worker: { readonly id: string; readonly address?: string | undefined }): Promise<RemoteIdentity | { readonly refused: string }> {
    if (auth === undefined) return { refused: 'no proof: start the worker with a join token (FNLOOM_WORKER_JOIN)' };
    const remotes = await this.#load();
    if (auth.kind === 'key') {
      const joined = remotes.workers.find((one) => one.key === auth.key && one.revokedAt === undefined);
      if (joined === undefined) return { refused: 'unknown key: this worker was removed or never joined; join again with a new token' };
      let ok: boolean;
      try {
        ok = verify(null, Buffer.from(nonce), createPublicKey({ key: Buffer.from(joined.key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(auth.signature, 'base64'));
      } catch {
        ok = false;
      }
      if (!ok) return { refused: 'the signature does not match this worker\'s key' };
      return { identity: `key:${joined.fingerprint}`, name: joined.name, pools: [joined.pool], labels: joined.labels };
    }
    const hash = tokenHash(auth.token);
    // a pool token the hub was started with
    const pool = this.#poolTokens().find((one) => sameHash(one.hash, hash));
    if (pool !== undefined) return { identity: `pool:${pool.pool}`, name: worker.id, pools: [pool.pool], labels: [] };
    const token = remotes.tokens.find((one) => sameHash(one.hash, hash));
    if (token === undefined || token.revokedAt !== undefined) return { refused: 'this join token is not known to the hub, or was revoked' };
    if (token.reusable) return { identity: `token:${token.id}`, name: worker.id, pools: [token.pool], labels: token.labels };
    if (auth.kind !== 'join') return { refused: 'this join token is for one machine: join with it once, with a key' };
    let fingerprint: string;
    try {
      createPublicKey({ key: Buffer.from(auth.key, 'base64'), format: 'der', type: 'spki' });
      fingerprint = keyFingerprint(auth.key);
    } catch {
      return { refused: 'the key sent with the join token could not be read' };
    }
    const already = remotes.workers.find((one) => one.token === token.id);
    if (already !== undefined) {
      // the same machine joining again before it kept that it had (it holds the token, which only it was given)
      if (already.key === auth.key && already.revokedAt === undefined) return { identity: `key:${already.fingerprint}`, name: already.name, pools: [already.pool], labels: already.labels, paired: true };
      return { refused: 'this join token was used already' };
    }
    const now = this.#o.clock();
    const joined: JoinedWorker = JoinedWorker.parse({
      id: `rw_${randomBytes(12).toString('base64url')}`, name: token.name, pool: token.pool, labels: token.labels, key: auth.key, fingerprint, token: token.id,
      workerId: worker.id, joinedAt: now,
    });
    await this.#save({ tokens: remotes.tokens.map((one) => (one.id === token.id ? { ...one, usedAt: now } : one)), workers: [...remotes.workers, joined] }, token.createdBy);
    this.#o.log.info('workers.remote.joined', { worker: joined.name, id: joined.id, pool: joined.pool, fingerprint, address: worker.address });
    return { identity: `key:${fingerprint}`, name: joined.name, pools: [joined.pool], labels: joined.labels, paired: true };
  }

  /** Make a join token; the token is in the answer, once. */
  async add(input: WorkerTokenInput, by: ActorId): Promise<WorkerTokenMade> {
    const parsed = WorkerTokenInput.parse(input);
    const token = `fwj_${randomBytes(32).toString('base64url')}`;
    const made: WorkerJoinToken = WorkerJoinToken.parse({
      id: `wjt_${randomBytes(9).toString('base64url')}`, name: parsed.name, pool: parsed.pool, labels: parsed.labels, reusable: parsed.reusable,
      hash: tokenHash(token), createdBy: by, createdAt: this.#o.clock(),
    });
    const remotes = await this.#load();
    await this.#save({ ...remotes, tokens: [...remotes.tokens, made] }, by);
    this.#o.log.info('workers.token.made', { id: made.id, name: made.name, pool: made.pool, reusable: made.reusable, by });
    const { hash: _hash, ...view } = made;
    return { token, view: { ...view, fromSettings: false }, command: `npx fnloom worker --hub ${this.#o.hubUrl} --join ${token}` };
  }

  /** Revoke a join token; workers connected with it (a reusable one) are let go. */
  async revoke(id: WorkerTokenId, by: ActorId): Promise<boolean> {
    const parsed = WorkerTokenId.parse(id);
    const remotes = await this.#load();
    const found = remotes.tokens.find((one) => one.id === parsed);
    if (found === undefined) return false;
    await this.#save({ ...remotes, tokens: remotes.tokens.map((one) => (one.id === parsed ? { ...one, revokedAt: this.#o.clock() } : one)) }, by);
    const closed = this.#o.broker?.()?.disconnect((identity) => identity === `token:${parsed}`) ?? 0;
    this.#o.log.warn('workers.token.revoked', { id: parsed, name: found.name, by, closed });
    return true;
  }

  /** Remove a worker that joined: its key is let in no more, and its connection is closed. */
  async remove(id: RemoteWorkerId, by: ActorId): Promise<boolean> {
    const parsed = RemoteWorkerId.parse(id);
    const remotes = await this.#load();
    const found = remotes.workers.find((one) => one.id === parsed);
    if (found === undefined) return false;
    await this.#save({ ...remotes, workers: remotes.workers.map((one) => (one.id === parsed ? { ...one, revokedAt: this.#o.clock() } : one)) }, by);
    const closed = this.#o.broker?.()?.disconnect((identity) => identity === `key:${found.fingerprint}`) ?? 0;
    this.#o.log.warn('workers.remote.removed', { id: parsed, name: found.name, by, closed });
    return true;
  }

  /** The tokens and joined workers, as the Workers page shows them. */
  async views(connected: ReadonlySet<string>): Promise<{ tokens: WorkerTokenView[]; workers: JoinedWorkerView[] }> {
    const remotes = await this.#load();
    const settings: WorkerTokenView[] = this.#poolTokens().map((one) => ({
      id: WorkerTokenId.parse(`wjt_settings-${one.pool}`), name: `${one.pool} pool (FNLOOM_WORKER_POOL_TOKENS)`, pool: one.pool, labels: [], reusable: true,
      createdBy: HUB_STANDIN, createdAt: 0, fromSettings: true,
    }));
    return {
      tokens: [...settings, ...remotes.tokens.map(({ hash: _hash, ...view }) => ({ ...view, fromSettings: false }))],
      workers: remotes.workers.map(({ key: _key, ...view }) => ({ ...view, connected: connected.has(`key:${view.fingerprint}`) })),
    };
  }
}

/** What the `/workers` upgrade needs. */
export interface WorkersUpgradeOptions {
  readonly broker: () => WorkerBroker | undefined;
  /** Whether remote workers may connect now. */
  readonly on: () => boolean;
  /** WebSocket ping interval (a worker that doesn't answer two is let go). */
  readonly heartbeat: number;
  /** The largest frame a remote worker may send. */
  readonly maxPayload: number;
  /** The address a request came from, as the hub trusts its proxies. */
  readonly address?: (req: IncomingMessage) => string | undefined;
}

/** The `/workers` upgrade: the `UpgradeHandler` shape the hub's front routes sockets to. */
export function workersUpgrade(options: WorkersUpgradeOptions) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: options.maxPayload, perMessageDeflate: false });
  const alive = new WeakMap<WebSocket, boolean>();
  const ping = setInterval(() => {
    for (const ws of sockets.clients) {
      if (alive.get(ws) === false) { ws.terminate(); continue; }
      alive.set(ws, false);
      ws.ping();
    }
  }, options.heartbeat);
  ping.unref();
  sockets.on('close', () => { clearInterval(ping); });
  return {
    sockets,
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
      const broker = options.broker();
      if (broker === undefined || !options.on()) {
        socket.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
        return;
      }
      sockets.handleUpgrade(req, socket, head, (ws) => {
        alive.set(ws, true);
        ws.on('pong', () => { alive.set(ws, true); });
        const address = options.address?.(req) ?? req.socket.remoteAddress;
        broker.acceptRemote((events) => wsChannel(ws, 'remote', address, events));
      });
    },
    close(conn: unknown): void {
      for (const ws of sockets.clients) if (ws === conn) ws.terminate();
    },
  };
}
