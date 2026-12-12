/**
 * The hub's one-shot cluster commands: `migrate --exit` (makes and upgrades the tables, copies a database another
 * version ran on, refuses data too new), `updater plan` (whether this version can take over the data, read-only),
 * `drain --wait` (asks the hub running on the data over its control channel) and `updater plan --control` (the full
 * precheck against a live hub's control port, a signed feed and a sandboxed checker).
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Json } from '@fnloom/core';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { makeAuthority, makeHubCertificate } from '../api/tls.ts';
import { fakeModules, testSettings } from '../api/testing/rig.ts';
import { noExtensions } from '../extensions/host.ts';
import { HubMeta } from '../store/hub-meta.ts';
import { openSqliteStore, SqliteStore } from '../store/sqlite.ts';
import { memoryLog } from '../testing.ts';
import { loadControlPublicKey, verifyToken } from '../updates/tokens.ts';
import { controlAddress, serveControl, serveControlTls } from '../updates/wire.ts';
import { drainHere, migrateOnly, planHere, planOverControl, runningHubFile } from './cluster.ts';
import type { HubSettings } from './env.ts';
import type { HubModules } from './index.ts';
import { HUB_INFO } from './info.ts';

/** Matchers typed as the values they stand for, so they sit in expected objects. */
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const anyOf = (type: NumberConstructor | StringConstructor): unknown => expect.any(type);
const including = (...items: unknown[]): unknown => expect.arrayContaining(items);
const withFields = (fields: Record<string, unknown>): unknown => expect.objectContaining(fields);

const dir = mkdtempSync(join(tmpdir(), 'fnloom-cluster-'));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

let folders = 0;
const folder = (name: string): string => {
  folders += 1;
  const path = join(dir, `${name}-${String(folders)}`);
  mkdirSync(path, { recursive: true });
  return path;
};

function settingsFor(data: string, backups = true): HubSettings {
  const base = testSettings();
  return {
    ...base,
    hubEnv: { ...base.hubEnv, FNLOOM_DATA: data, FNLOOM_DB_FILE: join(data, 'hub.sqlite') },
    updatesEnv: { ...base.updatesEnv, FNLOOM_BACKUPS: backups },
  };
}

const modules = (): HubModules => ({ ...fakeModules(), store: openSqliteStore });
const run = (settings: HubSettings, given: HubModules = modules()) => ({ settings, modules: given, extensions: noExtensions(), log: memoryLog().log });

/** Change `_hub` while no hub runs. */
async function withMeta(file: string, change: (meta: HubMeta) => Promise<void>, version: string): Promise<void> {
  const store = SqliteStore.open({ file, log: memoryLog().log });
  try {
    await change(new HubMeta(store.meta, { version, clock: Date.now, log: memoryLog().log }));
  } finally {
    await store.close();
  }
}

describe('migrate --exit', () => {
  it('migrates fresh data, then copies the database another version ran on, and refuses data too new', async () => {
    const data = folder('migrate');
    const settings = settingsFor(data);
    const first = await migrateOnly(run(settings));
    expect(first).toEqual({ exit: 0, result: { migrated: true, from: null, to: HUB_INFO.version, backup: null } });
    // a fresh database was nothing to copy, even though it exists now
    const again = await migrateOnly(run(settings));
    expect(again).toMatchObject({ exit: 0, result: { migrated: true, from: HUB_INFO.version } });

    await withMeta(settings.hubEnv.FNLOOM_DB_FILE, async (meta) => { await meta.recordStart(); }, '0.0.1-older');
    const upgraded = await migrateOnly(run(settings));
    expect(upgraded).toMatchObject({ exit: 0, result: { migrated: true, from: '0.0.1-older', to: HUB_INFO.version } });
    expect(upgraded.result['backup']).toEqual(expect.any(String));
    expect(readdirSync(join(data, 'backups')).some((name) => name.startsWith('hub-0.0.1-older-to-'))).toBe(true);

    await withMeta(settings.hubEnv.FNLOOM_DB_FILE, async (meta) => { await meta.recordStart({ epoch: 99, minReader: 99 }); }, '99.0.0');
    const refused = await migrateOnly(run(settings));
    expect(refused.exit).toBe(2);
    expect(refused.result).toMatchObject({ migrated: false, why: matching(/newer fnloom/) });
  });

  it('copies nothing when backups are off, and exits 1 when the migration fails', async () => {
    const data = folder('nobackup');
    const settings = settingsFor(data, false);
    await migrateOnly(run(settings));
    await withMeta(settings.hubEnv.FNLOOM_DB_FILE, async (meta) => { await meta.recordStart(); }, '0.0.1-older');
    expect(await migrateOnly(run(settings))).toMatchObject({ exit: 0, result: { from: '0.0.1-older', backup: null } });
    expect(existsSync(join(data, 'backups'))).toBe(false);

    const failing: HubModules = {
      ...modules(),
      store: async (options) => Object.assign(await openSqliteStore(options), { migrate: () => Promise.reject(new Error('disk full')) }),
    };
    expect(await migrateOnly(run(settings, failing))).toEqual({ exit: 1, result: { migrated: false, why: 'disk full' } });
    const odd: HubModules = {
      ...modules(),
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a driver that throws something not an Error
      store: async (options) => Object.assign(await openSqliteStore(options), { migrate: () => Promise.reject('locked') }),
    };
    expect((await migrateOnly(run(settings, odd))).result['why']).toBe('locked');
  });
});

describe('updater plan', () => {
  it('passes fresh data, warns when a newer version ran on it, and blocks data too new to read', async () => {
    const data = folder('plan');
    const settings = settingsFor(data);
    expect(await planHere(run(settings))).toEqual({ exit: 0, result: { version: HUB_INFO.version, from: null, epoch: null, verdict: 'pass', items: [] } });

    await migrateOnly(run(settings));
    const after = await planHere(run(settings));
    expect(after).toMatchObject({ exit: 0, result: { from: HUB_INFO.version, verdict: 'pass', epoch: anyOf(Number) } });

    await withMeta(settings.hubEnv.FNLOOM_DB_FILE, async (meta) => { await meta.recordStart(); }, '999.0.0');
    const warned = await planHere(run(settings));
    expect(warned).toMatchObject({ exit: 0, result: { verdict: 'warn', items: [{ id: 'data.newer-ran', level: 'warn' }] } });

    await withMeta(settings.hubEnv.FNLOOM_DB_FILE, async (meta) => { await meta.recordStart({ epoch: 99, minReader: 99 }); }, '999.0.0');
    const blocked = await planHere(run(settings));
    expect(blocked.exit).toBe(1);
    expect(blocked.result).toMatchObject({ verdict: 'block', epoch: 99, items: including(withFields({ id: 'data.too-new', level: 'block' })) });
  });
});

describe('drain --wait', () => {
  it('says there is no hub to ask when none wrote its control address', async () => {
    expect(await drainHere({ data: folder('nohub'), timeout: 1_000 })).toEqual({ exit: 1, result: { settled: false, why: 'no hub runs on this data' } });
  });

  async function hubAnswering(data: string, answer: (args: Record<string, Json>) => Json | Error) {
    const seen: Array<{ command: string; token: string; args: Record<string, Json> }> = [];
    const server = await serveControl(controlAddress(data, 'hub'), (request) => {
      seen.push({ command: request.command, token: request.token, args: request.args });
      const result = answer(request.args);
      return Promise.resolve(result instanceof Error ? { id: request.id, ok: false, error: { code: 'FAILED', message: result.message } } : { id: request.id, ok: true, result });
    });
    closers.push(() => server.close());
    mkdirSync(join(data, 'run'), { recursive: true });
    writeFileSync(runningHubFile(data), JSON.stringify({ address: server.address, pid: process.pid, boot: 'hub_b1', version: HUB_INFO.version }));
    return seen;
  }

  it('asks the running hub to drain with a token signed by the data folder\'s control key', async () => {
    const data = folder('drain');
    const seen = await hubAnswering(data, () => ({ settled: true, left: 0 }));
    expect(await drainHere({ data, timeout: 2_000 })).toEqual({ exit: 0, result: { settled: true, left: 0 } });
    expect(seen).toMatchObject([{ command: 'hub.drain', args: { wait: 2_000 } }]);
    const checked = verifyToken(loadControlPublicKey(data), seen[0]?.token ?? '', Date.now());
    expect(checked).toMatchObject({ ok: true, claims: { update: 'drain_hub_b1', caps: ['read', 'drain'], hub: true } });
  });

  it('exits 3 when what runs has not finished in time, and 1 when the hub fails the drain', async () => {
    const data = folder('slow');
    let answer: Json | Error = { settled: false, left: 2 };
    await hubAnswering(data, () => answer);
    expect(await drainHere({ data, timeout: 1_000 })).toEqual({ exit: 3, result: { settled: false, left: 2 } });
    answer = new Error('already draining');
    expect(await drainHere({ data, timeout: 1_000 })).toEqual({ exit: 1, result: { settled: false, why: 'already draining' } });
    answer = { nonsense: true };
    expect(await drainHere({ data, timeout: 1_000 })).toMatchObject({ exit: 1, result: { settled: false } });
  });
});

describe('updater plan --control', () => {
  const pair = generateKeyPairSync('ed25519');
  const KEY = { keyId: 'cluster-test-key', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  const signedFile = (path: string, bytes: Buffer): void => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, bytes);
    writeFileSync(`${path}.sig`, sign(null, bytes, pair.privateKey).toString('base64'));
  };
  const hashes = (bytes: Buffer) => ({ size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') });

  /** A signed feed with one version; its checker (when given) is a script that asks one probe and reports. */
  function feed(version: string, checker: string | undefined, listed = true): string {
    const at = folder('feed');
    const artifacts = [];
    if (checker !== undefined) {
      writeFileSync(join(at, 'check.mjs'), checker);
      artifacts.push({ id: 'checker', name: 'check.mjs', url: pathToFileURL(join(at, 'check.mjs')).href, ...hashes(Buffer.from(checker)) });
    }
    const manifest = {
      format: 1, product: 'fnloom', version, channel: 'stable', date: 'x', keyId: KEY.keyId, notes: { title: 'New things' },
      update: {
        fromAtLeast: '1.0.0', rolling: true, frontendRefresh: 'soft', apiEpoch: 1, apiAccepts: [1], schema: { epoch: 1, readsFrom: 0, minReader: 1 }, systems: { protocol: { min: 1, max: 2 } },
        runtime: { nodeRange: '>=22' }, actions: [], destructive: [],
      },
      artifacts,
    };
    signedFile(join(at, 'releases', version, 'manifest.json'), Buffer.from(JSON.stringify(manifest)));
    const versions = listed ? [{ version, date: 'x', fromAtLeast: '1.0.0', rolling: true, frontendRefresh: 'soft', destructive: false, actions: 0, title: version }] : [];
    signedFile(join(at, 'channels', 'stable.json'), Buffer.from(JSON.stringify({ format: 1, channel: 'stable', latest: version, versions, generatedAt: 'x' })));
    return pathToFileURL(at).href;
  }

  const CHECKER = `
process.on('message', (message) => {
  if (message.type === 'facts') {
    process.send({ type: 'probes', probes: [{ id: 'runs', op: 'count', table: 'runs', timeoutMs: 1000 }] });
  } else if (message.type === 'answers') {
    const runs = message.answers[0].value;
    process.send({ type: 'report', report: {
      format: 1, checker: '2.1.0', from: '2.0.0', to: '2.1.0', path: ['2.1.0'], at: 'x', took: 1, verdict: runs > 5 ? 'block' : 'pass',
      rolling: true, frontendRefresh: 'soft', estimate: { downloadBytes: 0, migrationSeconds: 0, downtimeSeconds: 0 },
      items: [{ id: 'runs', level: runs > 5 ? 'block' : 'pass', area: 'data', title: 'runs: ' + String(runs) }],
    } });
    process.exit(0);
  }
});
`;

  /** A live hub's control port at `version`, answering facts and probes. */
  async function controlPort(version: string, runs: number) {
    const ca = makeAuthority('fnloom.test');
    const server = makeHubCertificate(ca, { ips: ['127.0.0.1'], names: ['localhost'] }, Date.now(), true);
    const client = makeHubCertificate(ca, { ips: [], names: ['precheck.fnloom.test'] }, Date.now(), true);
    const asked: string[] = [];
    const port = await serveControlTls({ port: 0, host: '127.0.0.1', tls: { ...server, ca: ca.cert } }, (request) => {
      asked.push(request.command);
      const result: Json = request.command === 'facts.read'
        ? { hub: { version, node: process.versions.node, platform: process.platform, arch: process.arch } }
        : { id: typeof request.args['id'] === 'string' ? request.args['id'] : '', ok: true, value: runs };
      return Promise.resolve({ id: request.id, ok: true, result });
    });
    closers.push(() => port.close());
    return { address: port.address, tls: { ...client, ca: ca.cert }, asked };
  }

  it('passes at once when the running hub is already at the version', async () => {
    const live = await controlPort('2.1.0', 0);
    const outcome = await planOverControl({ address: live.address, tls: live.tls, baseUrl: 'file:///nowhere', keys: [KEY], work: folder('work'), to: '2.1.0' });
    expect(outcome).toMatchObject({ exit: 0, result: { from: '2.1.0', to: '2.1.0', verdict: 'pass', items: [] } });
    expect(live.asked).toEqual(['facts.read']);
  });

  it('blocks a version the channel does not list, and one that ships no checker', async () => {
    const live = await controlPort('2.0.0', 0);
    const unlisted = await planOverControl({ address: live.address, tls: live.tls, baseUrl: feed('2.1.0', undefined, false), keys: [KEY], work: folder('work'), to: '2.1.0' });
    expect(unlisted).toMatchObject({ exit: 1, result: { verdict: 'block', items: [{ id: 'path.unknown', title: "2.1.0 isn't in the stable channel" }] } });
    const bare = await planOverControl({ address: live.address, tls: live.tls, baseUrl: feed('2.1.0', undefined), keys: [KEY], work: folder('work'), to: '2.1.0' });
    expect(bare).toMatchObject({ exit: 1, result: { verdict: 'block', items: [{ id: 'checker.missing' }] } });
  });

  it('runs the release\'s checker on the live hub\'s facts, answering its probes over the control port', { timeout: 30_000 }, async () => {
    const quiet = await controlPort('2.0.0', 1);
    const work = folder('work');
    const passed = await planOverControl({ address: quiet.address, tls: quiet.tls, baseUrl: feed('2.1.0', CHECKER), keys: [KEY], work, to: '2.1.0' });
    expect(passed).toMatchObject({ exit: 0, result: { verdict: 'pass', items: [{ id: 'runs', title: 'runs: 1' }] } });
    expect(quiet.asked).toEqual(['facts.read', 'db.probe']);
    expect(existsSync(join(work, 'check.mjs'))).toBe(true);

    const busy = await controlPort('2.0.0', 9);
    const blocked = await planOverControl({ address: busy.address, tls: busy.tls, baseUrl: feed('2.1.0', CHECKER), keys: [KEY], work: folder('work'), to: '2.1.0' });
    expect(blocked).toMatchObject({ exit: 1, result: { verdict: 'block' } });
  });
});
