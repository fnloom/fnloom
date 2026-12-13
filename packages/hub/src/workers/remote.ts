/**
 * Remote workers: other machines that serve the hub's pools over the network (a desktop with a GPU serving a laptop's
 * hub, a spare machine, a cluster's worker pods). They connect to `/workers` on the hub's port (wss when the hub
 * answers https), are challenged, and prove who they are with one of:
 *
 * - a **one-time join token** an admin made under Admin › Workers (good for 24 hours unless the admin says otherwise),
 *   sent once with a key the worker made and its signature over the challenge with that key: the hub keeps the key,
 *   and from then on the worker signs each connection's challenge with it (the token is spent);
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
import { HEARTBEAT_GRACE, HEARTBEAT_SLACK } from '@ayepi/node';
import {
  ActorId, JoinedWorker, RemoteWorkerId, RevokedPoolToken, WORKER_REMOTES_OPTION, WorkerJoinToken, WorkerRemotes, WorkerTokenId, WorkerTokenInput,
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

/** A change to the remote workers' record: the record to write and who made the change; undefined: nothing to write. */
export type RemotesChange = { readonly value: WorkerRemotes; readonly by: ActorId } | undefined;

/** Where the remote workers' tokens and keys are kept. */
export interface RemoteStore {
  load(): Promise<WorkerRemotes | undefined>;
  /**
   * Change the record: `change` gets it as kept now and answers what to write. It is written only if no one changed it
   * meanwhile (another hub process on the same database); else `change` runs again on the newer record. Answers whether
   * something was written.
   */
  update(change: (current: WorkerRemotes) => RemotesChange, at: number): Promise<boolean>;
}

/** How many times a change is tried on a record others keep changing before it gives up. */
const UPDATE_TRIES = 8;

/** The record when nothing is kept yet. */
const NO_REMOTES: WorkerRemotes = { tokens: [], workers: [], revokedPoolTokens: [] };

/**
 * The remote workers' rows in the hub's options (the `workerRemotes` row). A change is written only over the version it
 * read: the row's `updatedAt` is moved on in the same transaction only where it still holds the value read (a
 * conditional update, which also locks the row until the change commits), so two hubs changing it at once never lose
 * each other's change (a revoke, a spent one-time token).
 */
export function hubOptionsRemoteStore(store: Pick<HubStore, 'table' | 'tx'>): RemoteStore {
  const read = async (from: Pick<HubStore, 'table'>) => {
    const row = await from.table('hubOptions').get(WORKER_REMOTES_OPTION);
    return row?.key === WORKER_REMOTES_OPTION ? { value: WorkerRemotes.parse(row.value), version: row.updatedAt } : undefined;
  };
  return {
    load: async () => (await read(store))?.value,
    update: async (change, at) => {
      for (let tries = 1; ; tries += 1) {
        const kept = await read(store);
        const next = change(kept?.value ?? NO_REMOTES);
        if (next === undefined) return false;
        if (kept === undefined) {
          // the first write: an insert, which another hub's first write makes fail (then read again)
          const inserted = await store.table('hubOptions').insert({ key: WORKER_REMOTES_OPTION, value: next.value, setBy: next.by, updatedAt: at }).then(() => true, (error: unknown) => {
            if (tries >= UPDATE_TRIES) throw error;
            return false;
          });
          if (inserted) return true;
          continue;
        }
        const version = Math.max(at, kept.version + 1);
        const written = await store.tx(async (tx) => {
          const table = tx.table('hubOptions');
          if (await table.updateWhere({ key: WORKER_REMOTES_OPTION, updatedAt: kept.version }, { updatedAt: version }) === 0) return false;
          await table.put({ key: WORKER_REMOTES_OPTION, value: next.value, setBy: next.by, updatedAt: version });
          return true;
        });
        if (written) return true;
        if (tries >= UPDATE_TRIES) throw new Error('the remote workers\' record kept changing under this change: try again');
      }
    },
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

/** How long a one-time join token can be joined with when the admin doesn't say (24 hours). */
export const JOIN_TOKEN_HOURS = 24;

/** The id a pool token from the hub's settings is shown with (`wjt_settings-<pool>`), and the pool back from one. */
const SETTINGS_TOKEN = 'wjt_settings-';

/** Keeps the join tokens and the workers that joined, and checks remote workers' proofs. */
export class RemoteWorkers implements RemoteGate {
  readonly #o: RemoteWorkersOptions;
  /** Identities connected now, with when last seen (not stored: the Workers page shows who is connected). */
  readonly #seen = new Map<string, number>();
  /** This hub's changes to the record, one at a time (the store's version check covers other hubs). */
  #writes: Promise<unknown> = Promise.resolve();

  constructor(options: RemoteWorkersOptions) {
    this.#o = options;
  }

  async #load(): Promise<WorkerRemotes> {
    return (await this.#o.store.load()) ?? NO_REMOTES;
  }

  /**
   * Change the record, after this hub's changes before it: `change` may run more than once (another hub changed the
   * record meanwhile), each time on the record as kept then; what its last run answered is returned.
   */
  #change<T>(change: (current: WorkerRemotes) => { readonly write?: RemotesChange; readonly answer: T }): Promise<T> {
    const run = this.#writes.then(async () => {
      let answer: { value: T } | undefined;
      await this.#o.store.update((current) => {
        const made = change(current);
        answer = { value: made.answer };
        return made.write;
      }, this.#o.clock());
      if (answer === undefined) throw new Error('the remote workers\' record was not read');
      return answer.value;
    });
    this.#writes = run.catch(() => undefined);
    return run;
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
      if (!signedBy(joined.key, nonce, auth.signature)) return { refused: 'the signature does not match this worker\'s key' };
      return { identity: `key:${joined.fingerprint}`, name: joined.name, pools: [joined.pool], labels: joined.labels };
    }
    const hash = tokenHash(auth.token);
    // a pool token the hub was started with, unless an admin revoked it
    const pool = this.#poolTokens().find((one) => sameHash(one.hash, hash));
    if (pool !== undefined) {
      if (remotes.revokedPoolTokens.some((one) => sameHash(one.hash, hash))) return { refused: 'this pool token was revoked under Admin › Workers: the hub needs a new one in its settings' };
      return { identity: `pool:${pool.pool}`, name: worker.id, pools: [pool.pool], labels: [] };
    }
    const found = remotes.tokens.find((one) => sameHash(one.hash, hash));
    if (found === undefined || found.revokedAt !== undefined) return { refused: 'this join token is not known to the hub, or was revoked' };
    const now = this.#o.clock();
    if (found.expiresAt !== undefined && now >= found.expiresAt) return { refused: 'this join token expired: make a new one under Admin › Workers' };
    if (found.reusable) return { identity: `token:${found.id}`, name: worker.id, pools: [found.pool], labels: found.labels };
    if (auth.kind !== 'join') return { refused: 'this join token is for one machine: join with it once, with a key' };
    let fingerprint: string;
    try {
      createPublicKey({ key: Buffer.from(auth.key, 'base64'), format: 'der', type: 'spki' });
      fingerprint = keyFingerprint(auth.key);
    } catch {
      return { refused: 'the key sent with the join token could not be read' };
    }
    // the machine proves it holds the key's private half: the token and the key alone (both sent in the join) aren't enough
    if (auth.signature === undefined || !signedBy(auth.key, nonce, auth.signature)) return { refused: 'the join was not signed with the key sent with it' };
    return this.#change((current): { write?: RemotesChange; answer: RemoteIdentity | { refused: string } } => {
      const token = current.tokens.find((one) => one.id === found.id);
      if (token === undefined || token.revokedAt !== undefined) return { answer: { refused: 'this join token is not known to the hub, or was revoked' } };
      const already = current.workers.find((one) => one.token === token.id);
      if (already !== undefined) {
        // the same machine joining again before it kept that it had: it signed with the key it joined with
        if (already.key === auth.key && already.revokedAt === undefined) return { answer: { identity: `key:${already.fingerprint}`, name: already.name, pools: [already.pool], labels: already.labels, paired: true } };
        return { answer: { refused: 'this join token was used already' } };
      }
      const joined: JoinedWorker = JoinedWorker.parse({
        id: `rw_${randomBytes(12).toString('base64url')}`, name: token.name, pool: token.pool, labels: token.labels, key: auth.key, fingerprint, token: token.id,
        workerId: worker.id, joinedAt: now,
      });
      return {
        write: { value: { ...current, tokens: current.tokens.map((one) => (one.id === token.id ? { ...one, usedAt: now } : one)), workers: [...current.workers, joined] }, by: token.createdBy },
        answer: { identity: `key:${fingerprint}`, name: joined.name, pools: [joined.pool], labels: joined.labels, paired: true },
      };
    }).then((answer) => {
      if ('identity' in answer && answer.identity === `key:${fingerprint}`) this.#o.log.info('workers.remote.joined', { worker: answer.name, pool: answer.pools[0], fingerprint, address: worker.address });
      return answer;
    });
  }

  /** Make a join token; the token is in the answer, once. */
  async add(input: WorkerTokenInput, by: ActorId): Promise<WorkerTokenMade> {
    const parsed = WorkerTokenInput.parse(input);
    const token = `fwj_${randomBytes(32).toString('base64url')}`;
    const now = this.#o.clock();
    const hours = parsed.expiresInHours ?? (parsed.reusable ? undefined : JOIN_TOKEN_HOURS);
    const made: WorkerJoinToken = WorkerJoinToken.parse({
      id: `wjt_${randomBytes(9).toString('base64url')}`, name: parsed.name, pool: parsed.pool, labels: parsed.labels, reusable: parsed.reusable,
      hash: tokenHash(token), createdBy: by, createdAt: now, ...(hours === undefined ? {} : { expiresAt: now + hours * 3_600_000 }),
    });
    await this.#change((current) => ({ write: { value: { ...current, tokens: [...current.tokens, made] }, by }, answer: undefined }));
    this.#o.log.info('workers.token.made', { id: made.id, name: made.name, pool: made.pool, reusable: made.reusable, expiresAt: made.expiresAt, by });
    const { hash: _hash, ...view } = made;
    return { token, view: { ...view, fromSettings: false }, command: `npx fnloom worker --hub ${this.#o.hubUrl} --join ${token}` };
  }

  /**
   * Revoke a join token; workers connected with it (a reusable one) are let go. A pool token from the hub's settings
   * (`wjt_settings-<pool>`) is refused from then on too, until the setting holds a new one.
   */
  async revoke(id: WorkerTokenId, by: ActorId): Promise<boolean> {
    const parsed = WorkerTokenId.parse(id);
    if (parsed.startsWith(SETTINGS_TOKEN)) return this.#revokePool(parsed.slice(SETTINGS_TOKEN.length), by);
    const now = this.#o.clock();
    const found = await this.#change((current) => {
      const token = current.tokens.find((one) => one.id === parsed);
      if (token === undefined) return { answer: undefined };
      return { write: { value: { ...current, tokens: current.tokens.map((one) => (one.id === parsed ? { ...one, revokedAt: now } : one)) }, by }, answer: token };
    });
    if (found === undefined) return false;
    const closed = this.#o.broker?.()?.disconnect((identity) => identity === `token:${parsed}`) ?? 0;
    this.#o.log.warn('workers.token.revoked', { id: parsed, name: found.name, by, closed });
    return true;
  }

  async #revokePool(pool: string, by: ActorId): Promise<boolean> {
    const tokens = this.#poolTokens().filter((one) => one.pool === pool);
    if (tokens.length === 0) return false;
    const now = this.#o.clock();
    await this.#change((current) => {
      const fresh = tokens.filter((one) => !current.revokedPoolTokens.some((revoked) => revoked.hash === one.hash));
      if (fresh.length === 0) return { answer: undefined };
      const added = fresh.map((one) => RevokedPoolToken.parse({ pool: one.pool, hash: one.hash, revokedBy: by, revokedAt: now }));
      return { write: { value: { ...current, revokedPoolTokens: [...current.revokedPoolTokens, ...added] }, by }, answer: undefined };
    });
    const closed = this.#o.broker?.()?.disconnect((identity) => identity === `pool:${pool}`) ?? 0;
    this.#o.log.warn('workers.token.revoked', { id: `${SETTINGS_TOKEN}${pool}`, name: `${pool} pool (FNLOOM_WORKER_POOL_TOKENS)`, by, closed });
    return true;
  }

  /** Remove a worker that joined: its key is let in no more, and its connection is closed. */
  async remove(id: RemoteWorkerId, by: ActorId): Promise<boolean> {
    const parsed = RemoteWorkerId.parse(id);
    const now = this.#o.clock();
    const found = await this.#change((current) => {
      const worker = current.workers.find((one) => one.id === parsed);
      if (worker === undefined) return { answer: undefined };
      return { write: { value: { ...current, workers: current.workers.map((one) => (one.id === parsed ? { ...one, revokedAt: now } : one)) }, by }, answer: worker };
    });
    if (found === undefined) return false;
    const closed = this.#o.broker?.()?.disconnect((identity) => identity === `key:${found.fingerprint}`) ?? 0;
    this.#o.log.warn('workers.remote.removed', { id: parsed, name: found.name, by, closed });
    return true;
  }

  /** The tokens and joined workers, as the Workers page shows them. */
  async views(connected: ReadonlySet<string>): Promise<{ tokens: WorkerTokenView[]; workers: JoinedWorkerView[] }> {
    const remotes = await this.#load();
    const settings: WorkerTokenView[] = this.#poolTokens().map((one) => {
      const revoked = remotes.revokedPoolTokens.find((entry) => entry.hash === one.hash);
      return {
        id: WorkerTokenId.parse(`${SETTINGS_TOKEN}${one.pool}`), name: `${one.pool} pool (FNLOOM_WORKER_POOL_TOKENS)`, pool: one.pool, labels: [], reusable: true,
        createdBy: HUB_STANDIN, createdAt: 0, fromSettings: true, ...(revoked === undefined ? {} : { revokedAt: revoked.revokedAt }),
      };
    });
    return {
      tokens: [...settings, ...remotes.tokens.map(({ hash: _hash, ...view }) => ({ ...view, fromSettings: false }))],
      workers: remotes.workers.map(({ key: _key, ...view }) => ({ ...view, connected: connected.has(`key:${view.fingerprint}`) })),
    };
  }
}

/** Whether `signature` (base64) is the key's (Ed25519, SPKI DER, base64) over the nonce. */
function signedBy(key: string, nonce: string, signature: string): boolean {
  try {
    return verify(null, Buffer.from(nonce), createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(signature, 'base64'));
  } catch {
    return false;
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
  let due = Date.now() + options.heartbeat;
  const ping = setInterval(() => {
    // a check that runs late means the loop was held (a GC pause, a busy machine): a pong may be queued unread behind
    // this timer, so a silent socket gets a grace before it is let go (as `@ayepi/node`'s own heartbeat does)
    const held = Date.now() - due > HEARTBEAT_SLACK;
    due = Date.now() + options.heartbeat;
    for (const ws of sockets.clients) {
      if (alive.get(ws) === false) {
        if (held) setTimeout(() => { if (alive.get(ws) === false) ws.terminate(); }, HEARTBEAT_GRACE).unref();
        else ws.terminate();
        continue;
      }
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
