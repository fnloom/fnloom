/**
 * Remote workers' proofs and tokens (`RemoteWorkers`) on the hub's real options table: every way a proof is refused
 * (none, an unknown or removed key, a bad signature, an unknown, revoked or expired token, a one-time token sent as a
 * pool token, a key that can't be read, a join that wasn't signed), joining once with a key and proving it after,
 * revoking and removing what isn't there, pool tokens from the settings, and the `/workers` upgrade when remote
 * workers are off.
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ActorId } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { memoryLog, testStore } from '../testing.ts';
import { WorkerBroker } from './broker.ts';
import { hubOptionsRemoteStore, parsePoolTokens, RemoteWorkers, tokenHash, workersUpgrade, WORKERS_PATH } from './remote.ts';

const ADMIN = ActorId.parse('act_admin');
const POOL_TOKEN = 'a-pool-token-for-the-gpu-pool-long-enough-0123';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The port a server listens on. */
function portOf(address: string | AddressInfo | null): number {
  return address !== null && typeof address === 'object' ? address.port : 0;
}

/** Remote workers on a real store, with a clock the test moves. */
async function remotes() {
  const store = await testStore();
  cleanups.push(() => store.close());
  const time = { now: 1_000_000 };
  const { log, records } = memoryLog();
  const made = new RemoteWorkers({ store: hubOptionsRemoteStore(store), clock: () => time.now, log, poolTokens: () => [{ pool: 'gpu', hash: tokenHash(POOL_TOKEN) }], hubUrl: 'https://hub.example' });
  return { remotes: made, time, records, store };
}

/** An Ed25519 key a worker keeps: its public half as sent, and a signer over a nonce. */
function key(): { readonly key: string; readonly sign: (nonce: string) => string; readonly privateKey: KeyObject } {
  const pair = generateKeyPairSync('ed25519');
  return {
    key: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    sign: (nonce) => sign(null, Buffer.from(nonce), pair.privateKey).toString('base64'),
    privateKey: pair.privateKey,
  };
}

const worker = { id: 'machine-1', address: '10.0.0.9' };

/** Why a proof was refused ('' when it was let in). */
function refusal(checked: { readonly refused: string } | { readonly identity: string }): string {
  return 'refused' in checked ? checked.refused : '';
}

describe('remote workers\' proofs', () => {
  it('are refused when missing, unknown, revoked or expired', async () => {
    const { remotes: r, time } = await remotes();
    expect(refusal(await r.check(undefined, 'n', worker))).toContain('no proof');
    const stranger = key();
    expect(refusal(await r.check({ kind: 'key', key: stranger.key, signature: stranger.sign('n') }, 'n', worker))).toContain('unknown key');
    expect(refusal(await r.check({ kind: 'pool', token: 'never-made' }, 'n', worker))).toContain('not known to the hub');
    const short = await r.add({ name: 'Short lived', pool: 'cpu', labels: [], reusable: true, expiresInHours: 1 }, ADMIN);
    time.now += 2 * 3_600_000;
    expect(refusal(await r.check({ kind: 'pool', token: short.token }, 'n', worker))).toContain('expired');
    const reusable = await r.add({ name: 'Pods', pool: 'cpu', labels: ['fast'], reusable: true }, ADMIN);
    expect(await r.check({ kind: 'pool', token: reusable.token }, 'n', worker)).toEqual({ identity: `token:${reusable.view.id}`, name: 'machine-1', pools: ['cpu'], labels: ['fast'] });
    expect(await r.revoke(reusable.view.id, ADMIN)).toBe(true);
    expect(refusal(await r.check({ kind: 'pool', token: reusable.token }, 'n', worker))).toContain('revoked');
    expect(await r.revoke('wjt_nothing-like-it', ADMIN)).toBe(false);
  });

  it('join a machine once with a one-time token and its key, which proves it from then on', async () => {
    const { remotes: r, records } = await remotes();
    const once = await r.add({ name: 'Desk', pool: 'cpu', labels: [], reusable: false }, ADMIN);
    expect(once.command).toBe(`npx fnloom worker --hub https://hub.example --join ${once.token}`);
    const mine = key();
    // sent as a pool token, a one-time token is refused
    expect(refusal(await r.check({ kind: 'pool', token: once.token }, 'n1', worker))).toContain('for one machine');
    expect(refusal(await r.check({ kind: 'join', token: once.token, key: 'bm90IGEga2V5', signature: 'x' }, 'n1', worker))).toContain('could not be read');
    expect(refusal(await r.check({ kind: 'join', token: once.token, key: mine.key }, 'n1', worker))).toContain('not signed');
    const joined = await r.check({ kind: 'join', token: once.token, key: mine.key, signature: mine.sign('n1') }, 'n1', worker);
    expect(joined).toMatchObject({ name: 'Desk', pools: ['cpu'], paired: true });
    expect(records.some((record) => record.msg === 'workers.remote.joined')).toBe(true);
    // the same machine again with the token (it hadn't kept that it joined): let in with its key
    expect(await r.check({ kind: 'join', token: once.token, key: mine.key, signature: mine.sign('n2') }, 'n2', worker)).toMatchObject({ paired: true });
    // another machine with the spent token: refused
    const other = key();
    expect(await r.check({ kind: 'join', token: once.token, key: other.key, signature: other.sign('n3') }, 'n3', worker)).toEqual({ refused: 'this join token was used already' });
    // from now on its key proves it, signed over the nonce
    expect(await r.check({ kind: 'key', key: mine.key, signature: mine.sign('n4') }, 'n4', worker)).toMatchObject({ name: 'Desk', pools: ['cpu'] });
    expect(refusal(await r.check({ kind: 'key', key: mine.key, signature: other.sign('n5') }, 'n5', worker))).toContain('signature does not match');
    const view = await r.views(new Set(['identity' in joined ? joined.identity : '']));
    expect(view.workers).toEqual([expect.objectContaining({ name: 'Desk', connected: true })]);
    const [listed] = view.workers;
    expect(await r.remove(listed?.id ?? 'rw_missing-one', ADMIN)).toBe(true);
    expect(await r.remove('rw_no-such-worker', ADMIN)).toBe(false);
    expect(refusal(await r.check({ kind: 'key', key: mine.key, signature: mine.sign('n6') }, 'n6', worker))).toContain('unknown key');
  });

  it('take the pool tokens from the settings until an admin revokes them', async () => {
    const { remotes: r } = await remotes();
    expect(await r.check({ kind: 'pool', token: POOL_TOKEN }, 'n', worker)).toEqual({ identity: 'pool:gpu', name: 'machine-1', pools: ['gpu'], labels: [] });
    expect((await r.views(new Set())).tokens).toEqual([expect.objectContaining({ id: 'wjt_settings-gpu', fromSettings: true })]);
    expect(await r.revoke('wjt_settings-none', ADMIN)).toBe(false);
    expect(await r.revoke('wjt_settings-gpu', ADMIN)).toBe(true);
    // revoking it twice changes nothing more
    expect(await r.revoke('wjt_settings-gpu', ADMIN)).toBe(true);
    expect(refusal(await r.check({ kind: 'pool', token: POOL_TOKEN }, 'n', worker))).toContain('pool token was revoked');
    expect((await r.views(new Set())).tokens[0]?.revokedAt).toBeDefined();
  });
});

describe('pool tokens in the settings', () => {
  it('are pool=token pairs, each token long enough', () => {
    expect(parsePoolTokens(' cpu = ' + POOL_TOKEN + ' , ')).toEqual([{ pool: 'cpu', hash: tokenHash(POOL_TOKEN) }]);
    expect(() => parsePoolTokens('no-equals-sign-here')).toThrow('FNLOOM_WORKER_POOL_TOKENS');
    expect(() => parsePoolTokens('cpu=short')).toThrow('(cpu)');
    expect(() => parsePoolTokens(`Bad Pool=${POOL_TOKEN}`)).toThrow('FNLOOM_WORKER_POOL_TOKENS');
  });
});

describe('the /workers upgrade', () => {
  it('answers 404 when remote workers are off, and lets a socket go by its connection', async () => {
    const { log } = memoryLog();
    const broker = new WorkerBroker({ log, clock: Date.now, token: 'x'.repeat(40), version: '1', grace: 100 });
    let on = false;
    const upgrade = workersUpgrade({ broker: () => broker, on: () => on, heartbeat: 30, maxPayload: 1024 * 1024, address: () => '10.2.2.2' });
    const server: Server = createServer((_req, res) => { res.writeHead(404).end(); });
    server.on('upgrade', (req, socket, head) => { upgrade.upgrade(req, socket, head); });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    cleanups.push(() => new Promise<void>((resolve) => { upgrade.sockets.close(); server.close(() => { resolve(); }); }));
    const url = `ws://127.0.0.1:${portOf(server.address())}${WORKERS_PATH}`;
    const refused = new WebSocket(url);
    const status = await new Promise<number | undefined>((resolve) => {
      refused.on('unexpected-response', (_req, res) => { resolve(res.statusCode); });
      refused.on('error', () => { resolve(undefined); });
    });
    expect(status).toBe(404);
    on = true;
    const ws = new WebSocket(url);
    const first = await new Promise<Buffer>((resolve) => { ws.on('message', (data: Buffer) => { resolve(data); }); });
    expect(first.length).toBeGreaterThan(0);
    const [client] = [...upgrade.sockets.clients];
    const closed = new Promise<void>((resolve) => { ws.on('close', () => { resolve(); }); });
    upgrade.close({});
    upgrade.close(client);
    await closed;
    await broker.close();
  });
});

describe('workersUpgrade heartbeat', () => {
  it('lets go of a worker that stops answering pings', async () => {
    const { log } = memoryLog();
    const broker = new WorkerBroker({ log, clock: Date.now, token: 'x'.repeat(40), version: '1', grace: 100 });
    const upgrade = workersUpgrade({ broker: () => broker, on: () => true, heartbeat: 30, maxPayload: 1024 * 1024 });
    const server: Server = createServer((_req, res) => { res.writeHead(404).end(); });
    server.on('upgrade', (req, socket, head) => { upgrade.upgrade(req, socket, head); });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    cleanups.push(() => new Promise<void>((resolve) => { upgrade.sockets.close(); server.closeAllConnections(); server.close(() => { resolve(); }); }));
    const ws = new WebSocket(`ws://127.0.0.1:${portOf(server.address())}${WORKERS_PATH}`, { autoPong: false });
    const code = await new Promise<number>((resolve) => { ws.on('close', (c) => { resolve(c); }); });
    expect(code).toBe(1006); // terminated by the hub, not closed
    await broker.close();
  });
});
