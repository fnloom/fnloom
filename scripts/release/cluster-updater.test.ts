/**
 * A cluster update's two hooks, in one process: hubs on a container platform with their control port (mutual TLS), a
 * feed with the release's real installer (built here, signed with a test key), the pre-upgrade Job running the
 * installer up to where the platform must start the new version, then a hub of the new version on the same data and
 * the post-upgrade Job finishing the update.
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mintId, type UserActor } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { buildUpdater } from './updater.ts';
import { makeAuthority, makeHubCertificate } from '../../packages/hub/src/api/tls.ts';
import { memoryLog, testStore } from '../../packages/hub/src/testing.ts';
import { runClusterUpdater } from '../../packages/hub/src/updates/cluster-updater.ts';
import type { UpdateJobState } from '../../packages/hub/src/updates/k8s.ts';
import { CLUSTER_TOKEN, UpdateService } from '../../packages/hub/src/updates/service.ts';

const pair = generateKeyPairSync('ed25519');
const KEY = { keyId: 'cluster-test', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const temp = (name: string): string => mkdtempSync(join(tmpdir(), `fnloom-${name}-`));
const hashes = (bytes: Buffer) => ({ size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') });
const signed = (path: string, value: unknown): void => {
  const bytes = Buffer.from(JSON.stringify(value));
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, bytes);
  writeFileSync(`${path}.sig`, sign(null, bytes, pair.privateKey).toString('base64'));
};

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

/** A feed with 1.1.0 and its real installer and checker. */
async function feed(): Promise<string> {
  const dir = temp('cluster-feed');
  const built = await buildUpdater(join(dir, 'files'), '1.1.0');
  signed(join(dir, 'releases', '1.1.0', 'manifest.json'), {
    format: 1, product: 'fnloom', version: '1.1.0', channel: 'stable', date: 'x', keyId: KEY.keyId, notes: { title: 'Next' },
    update: {
      fromAtLeast: '1.0.0', rolling: true, frontendRefresh: 'soft', apiEpoch: 1, apiAccepts: [1], schema: { epoch: 1, readsFrom: 0, minReader: 1 }, systems: { protocol: { min: 1, max: 2 } },
      runtime: { nodeRange: '>=22' }, actions: [], destructive: [],
    },
    artifacts: [
      { id: 'updater', name: 'updater.mjs', url: pathToFileURL(built.updater).href, ...hashes(readFileSync(built.updater)) },
      { id: 'checker', name: 'check.mjs', url: pathToFileURL(built.checker).href, ...hashes(readFileSync(built.checker)) },
    ],
  });
  signed(join(dir, 'channels', 'stable.json'), { format: 1, channel: 'stable', latest: '1.1.0', versions: [{ version: '1.1.0', date: 'x', fromAtLeast: '1.0.0', rolling: true, frontendRefresh: 'soft', destructive: false, actions: 0, title: '1.1.0' }], generatedAt: 'x' });
  return pathToFileURL(dir).href;
}

describe('a cluster update', () => {
  it('runs the installer up to the rollout before the upgrade, keeps the update, and finishes it after', async () => {
    const baseUrl = await feed();
    const data = temp('cluster-data');
    const store = await testStore();
    const admin: UserActor = { id: mintId('actor'), kind: 'user', name: 'Admin', about: '', email: 'a@example.com', role: 'admin', createdAt: 1, disabled: false };
    await store.table('actors').insert(admin);
    const ca = makeAuthority('fnloom.test');
    const server = makeHubCertificate(ca, { ips: ['127.0.0.1'], names: ['localhost'] });
    // the installer Jobs' certificate (the chart's is fnloom-update-installer)
    const job = { ...makeHubCertificate(ca, { ips: [], names: ['installer.fnloom.test'] }, Date.now(), true), ca: ca.cert };
    const intake = { isHeld: false, hold() { this.isHeld = true; }, resume() { this.isHeld = false; }, held() { return this.isHeld; } };
    const hub = async (version: string): Promise<UpdateService> => {
      const updates = new UpdateService({
        store, log: memoryLog().log, clock: () => Date.now(), data, version, boot: `boot_${version}`, intake,
        settings: {
          baseUrl, keysFile: '', checkEvery: 60_000, drainSoft: 1_000, holdFor: 30_000, controlPath: '', launcher: '', platform: 'kubernetes',
          controlPort: { port: 0, host: '127.0.0.1', tls: { ...server, ca: ca.cert }, clients: { 'installer.fnloom.test': 'installer' } },
        },
        notify: () => Promise.resolve(), checkType: () => Promise.resolve([]), cancelRun: () => Promise.resolve(),
        backup: (file) => { writeFileSync(file, 'copy'); return Promise.resolve(true); },
        facts: () => Promise.resolve({ hub: { version, steps: [], driver: 'sqlite', node: process.versions.node, platform: process.platform, arch: process.arch, launcher: false, deployment: 'machine' }, systems: [], extensions: [], settings: [] }),
        keys: [KEY],
      });
      await updates.start();
      closers.push(() => updates.stop());
      return updates;
    };
    let kept: UpdateJobState | undefined;
    const state = { read: () => Promise.resolve(kept), write: (s: UpdateJobState) => { kept = s; return Promise.resolve(); }, remove: () => { kept = undefined; return Promise.resolve(); } };
    const old = await hub('1.0.0');
    const pre = await runClusterUpdater({ address: old.controlPortAddress ?? '', tls: job, baseUrl, keys: [KEY], phase: 'pre', work: temp('cluster-pre'), state, version: '1.1.0', clusterToken: CLUSTER_TOKEN });
    expect(pre).toMatchObject({ exit: 0, result: { phase: 'pre', request: { image: { tag: '1.1.0' } } } });
    expect(kept?.to).toBe('1.1.0');
    expect(intake.held()).toBe(true);
    await old.stop();
    // the platform rolled out the new image: its hub, on the same data, finishes the update
    const next = await hub('1.1.0');
    const post = await runClusterUpdater({ address: next.controlPortAddress ?? '', tls: job, baseUrl, keys: [KEY], phase: 'post', work: temp('cluster-post'), state, version: '1.1.0', clusterToken: CLUSTER_TOKEN });
    const ended = (await store.table('updates').find({ limit: 5 })).items[0];
    expect({ post, outcome: ended?.outcome }).toMatchObject({ post: { exit: 0, result: { phase: 'post', state: 'done' } }, outcome: 'Updated to 1.1.0.' });
    expect(kept).toBeUndefined();
    const row = (await store.table('updates').find({ limit: 5 })).items[0];
    expect(row?.state).toBe('done');
    expect(row?.backup).toBeDefined();
  }, 240_000);
});
