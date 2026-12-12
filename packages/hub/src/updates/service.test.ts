import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mintId, type Json, type RunId, type UserActor } from '@fnloom/core';
import { z } from 'zod';
import type { NotificationInput } from '../chat/index.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryLog, testStore } from '../testing.ts';
import { CLUSTER_TOKEN, UpdateService, type UpdateServiceOptions } from './service.ts';
import type { DataStep } from '../store/hub-meta.ts';
import type { BackupMethod, PolicyAnswer, UpdateApprovalRequest, UpdatePolicy } from './policy.ts';
import { createServer } from 'node:http';
import { writeCurrent } from './stage.ts';
import { packTarGz } from './tar.ts';
import { callControl, callControlTls, serveControl } from './wire.ts';
import { makeAuthority, makeHubCertificate } from '../api/tls.ts';

const pair = generateKeyPairSync('ed25519');
const KEY = { keyId: 'unit-test-key', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const temp = (name: string): string => mkdtempSync(join(tmpdir(), `fnloom-${name}-`));
const signedFile = (path: string, bytes: Buffer): void => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, bytes); writeFileSync(`${path}.sig`, sign(null, bytes, pair.privateKey).toString('base64')); };
const hashes = (bytes: Buffer) => ({ size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') });

/** A feed folder with one version, its runtime bundle and a stand-in installer. */
function feed(version: string, extra: { destructive?: boolean; updater?: Record<string, Json>; before?: boolean } = {}): string {
  const dir = temp('svc-feed');
  const bundle = temp('svc-bundle');
  writeFileSync(join(bundle, 'runtime.json'), JSON.stringify({ format: 1, version }));
  const tar = packTarGz(bundle);
  writeFileSync(join(dir, 'runtime.tar.gz'), tar);
  writeFileSync(join(dir, 'updater.mjs'), 'export {};');
  const artifacts = [
    { id: `runtime-${process.platform}-${process.arch}`, name: 'runtime.tar.gz', url: pathToFileURL(join(dir, 'runtime.tar.gz')).href, ...hashes(tar) },
    { id: 'updater', name: 'updater.mjs', url: pathToFileURL(join(dir, 'updater.mjs')).href, ...hashes(Buffer.from('export {};')) },
  ];
  const manifest = {
    format: 1, product: 'fnloom', version, channel: 'stable', date: 'x', keyId: KEY.keyId, notes: { title: 'New things' },
    update: {
      fromAtLeast: '1.0.0', rolling: true, frontendRefresh: 'soft', apiEpoch: 1, apiAccepts: [1], schema: { epoch: 1, readsFrom: 0, minReader: 1 }, systems: { protocol: { min: 1, max: 2 } },
      runtime: { nodeRange: '>=22' }, actions: [{ id: 'after', when: 'after', who: 'admin', text: 'Look around.' }, ...(extra.before === true ? [{ id: 'export', when: 'before', who: 'admin', blocking: true, text: 'Export your old notes.' }] : [])],
      destructive: extra.destructive === true ? [{ id: 'd', what: 'Something goes.' }] : [],
      ...(extra.updater === undefined ? {} : { updater: extra.updater }),
    },
    artifacts,
  };
  signedFile(join(dir, 'releases', version, 'manifest.json'), Buffer.from(JSON.stringify(manifest)));
  signedFile(join(dir, 'channels', 'stable.json'), Buffer.from(JSON.stringify({ format: 1, channel: 'stable', latest: version, versions: [{ version, date: 'x', fromAtLeast: '1.0.0', rolling: true, frontendRefresh: 'soft', destructive: false, actions: 1, title: version }], generatedAt: 'x' })));
  return pathToFileURL(dir).href;
}

const ADMIN = mintId('actor');
const RUN = mintId('run');
const Asked = z.object({ id: z.string() });
const Backup = z.object({ made: z.boolean(), file: z.string() });

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

async function service(options: { feedUrl: string; launcher?: boolean; version?: string; answer?: (command: string, args: Record<string, Json>) => Json | Error; extra?: Partial<UpdateServiceOptions> }) {
  const data = temp('svc-data');
  const store = await testStore();
  const { log, records } = memoryLog();
  const notified: NotificationInput[] = [];
  const intake = { isHeld: false, hold() { this.isHeld = true; }, resume() { this.isHeld = false; }, held() { return this.isHeld; } };
  const cancelled: RunId[] = [];
  const queued: { leased: number; byType: Record<string, number> } = { leased: 0, byType: {} };
  let launcher: { address: string; requests: Array<{ command: string; token: string; args: Record<string, Json> }> } | undefined;
  if (options.launcher === true) {
    const requests: Array<{ command: string; token: string; args: Record<string, Json> }> = [];
    const server = await serveControl(join(data, 'run', 'launcher.sock').length < 100 && process.platform !== 'win32' ? join(data, 'run', 'launcher.sock') : `\\\\.\\pipe\\fnloom-test-${String(Date.now())}-${String(Math.random()).slice(2)}`, (request) => {
      requests.push({ command: request.command, token: request.token, args: request.args });
      // an installer it was asked to run is running; anything else answers as it is told
      const answer = options.answer?.(request.command, request.args) ?? (request.command === 'updater.status' ? { running: true } : { started: true });
      return Promise.resolve(answer instanceof Error ? { id: request.id, ok: false, error: { code: 'FAILED', message: answer.message } } : { id: request.id, ok: true, result: answer });
    });
    closers.push(() => server.close());
    launcher = { address: server.address, requests };
  }
  const admin: UserActor = { id: ADMIN, kind: 'user', name: 'Admin', about: '', email: 'a@example.com', role: 'admin', createdAt: 1, disabled: false };
  await store.table('actors').insert(admin);
  const updates = new UpdateService({
    store, log, clock: () => Date.now(), data, version: options.version ?? '1.0.0', boot: 'boot_1', intake,
    settings: { baseUrl: options.feedUrl, keysFile: '', checkEvery: 60_000, drainSoft: 1_000, holdFor: 5_000, controlPath: '', launcher: launcher?.address ?? '' },
    notify: (input) => { notified.push(input); return Promise.resolve(); },
    checkType: (_type, value) => Promise.resolve(value === 'install' || value === 'cancel' || typeof value === 'boolean' ? [] : ['not one of the choices']),
    cancelRun: (run) => { cancelled.push(run); return Promise.resolve(); },
    backup: (file) => { writeFileSync(file, 'copy'); return Promise.resolve(true); },
    facts: () => Promise.resolve({ hub: { version: '1.0.0', steps: [], driver: 'sqlite', node: process.versions.node, platform: process.platform, arch: process.arch, launcher: false, deployment: 'machine' }, systems: [], extensions: [], settings: [] }),
    keys: [KEY], queue: () => Promise.resolve(queued),
    ...options.extra,
  });
  await updates.start();
  closers.push(() => updates.stop());
  return { updates, store, data, notified, intake, cancelled, launcher, records, queued };
}

/** The installer's token the hub handed the launcher with `updater.run`. */
function installerToken(request: { args: Record<string, Json> } | undefined): string {
  const token = request?.args['token'];
  return typeof token === 'string' ? token : '';
}

/** An update that brought this hub from `from` to `to`, with its plan's data changes, as a finished row. */
async function pastUpdate(store: Awaited<ReturnType<typeof testStore>>, data: string, from: string, to: string, destructive: boolean): Promise<string> {
  const id = `upd_past_${from}`;
  mkdirSync(join(data, 'updates', id), { recursive: true });
  const combined = { to, actions: [], destructive: destructive ? [{ id: 'd', what: 'Old notes became documents.', backupRequired: true }] : [], migrations: [] };
  writeFileSync(join(data, 'updates', id, 'plan.json'), JSON.stringify({ update: id, from, to, combined, artifacts: [], manifestSha256: 'm', dryRun: false, timeouts: { drainSoft: 1, drainHard: 2, start: 1, ready: 1 } }));
  await store.table('updates').insert({ id, from, to, path: [to], state: 'done', rolling: false, by: ADMIN, startedAt: 1, dryRun: false, log: [], backup: join(data, 'backups', 'before.sqlite') });
  return id;
}

describe('the update service', () => {
  it('finds an update, tells the admins once, and keeps the settings', async () => {
    const { updates, notified } = await service({ feedUrl: feed('1.1.0') });
    await updates.check();
    await updates.check();
    const view = await updates.view();
    expect(view.available?.version).toBe('1.1.0');
    expect(view.lastCheck?.ok).toBe(true);
    expect(view.install.ok).toBe(false);
    expect(notified.filter((n) => n.key === 'update:available')).toHaveLength(1);
    await updates.setSettings({ check: false, channel: 'beta' });
    expect(updates.settings).toEqual({ check: false, autoInstall: false, channel: 'beta', when: 'idle', quietHours: { start: '02:00', end: '05:00' }, dataChanges: 'ask' });
    await updates.check();
  });

  it('says why a check failed', async () => {
    const { updates } = await service({ feedUrl: pathToFileURL(temp('empty')).href });
    await updates.check(true);
    expect((await updates.view()).lastCheck).toMatchObject({ ok: false, error: 'the list of versions is missing from the update folder' });
  });

  it("checks fine when a release's signature is missing, naming it and never offering it", async () => {
    const url = feed('1.1.0');
    rmSync(join(fileURLToPath(url), 'releases', '1.1.0', 'manifest.json.sig'));
    const { updates } = await service({ feedUrl: url });
    await updates.check(true);
    const view = await updates.view();
    expect(view.available).toBeUndefined();
    expect(view.lastCheck).toMatchObject({ ok: true, unavailable: [{ version: '1.1.0', why: 'its signature is missing from the update folder' }], held: "1.1.0 isn't available from the update folder right now, so this hub can't update past it yet." });
  });

  it('installs through the launcher with a token, and serves the installer the commands its token allows', async () => {
    const { updates, launcher, intake, store, notified, data } = await service({ feedUrl: feed('1.1.0', { destructive: true }), launcher: true });
    await updates.check();
    const row = await updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN);
    const run = launcher?.requests.find((r) => r.command === 'updater.run');
    expect(run?.args['update']).toBe(row.id);
    // the request names only the update, with the hub's own token; the installer's token goes with it
    expect(Object.keys(run?.args ?? {}).sort()).toEqual(['token', 'update']);
    const token = typeof run?.args['token'] === 'string' ? run.args['token'] : '';
    expect(token).not.toBe(run?.token);
    const send = (command: string, args: Record<string, Json> = {}, key?: string): Promise<Json> => callControl(updates.address ?? '', { id: '1', token, command, args, ...(key === undefined ? {} : { key }) });

    expect(await send('plan.read')).toMatchObject({ update: row.id, to: '1.1.0' });
    expect(await send('instance.health')).toMatchObject({ ok: true, version: '1.0.0' });
    expect(await send('facts.read')).toMatchObject({ hub: { launcher: true } });
    expect(await send('db.probe', { id: 'runs.count', op: 'count', table: 'runs' })).toEqual({ id: 'runs.count', ok: true, value: 0 });
    expect(await send('db.probe', { id: 's', op: 'count', table: 'secrets' })).toMatchObject({ ok: false });
    expect(await send('db.probe', { id: 'x', op: 'exists', table: 'gone' })).toMatchObject({ ok: true, value: false });
    expect(await send('db.probe', { id: 'm', op: 'meta' })).toMatchObject({ ok: true });
    expect(await send('db.probe', { id: 'z', op: 'size' })).toMatchObject({ ok: true });

    // a question, answered in the app with its type checked
    const asked = await send('person.ask', { id: 'go', title: 'Install now?', why: 'A copy is made.', type: { name: 'text' } }, `${row.id}:confirm:1`).then((value) => Asked.parse(value));
    expect(notified.some((n) => n.key === `update-ask:${asked.id}`)).toBe(true);
    expect(await send('person.answer', { ask: asked.id })).toEqual({ status: 'open' });
    await expect(updates.answer(asked.id, 'maybe', ADMIN)).rejects.toThrow('not one of the choices');
    await updates.answer(asked.id, 'install', ADMIN);
    expect(await send('person.answer', { ask: asked.id })).toEqual({ status: 'answered', answer: 'install' });

    // the same key answers the stored result, once
    const again = await send('person.ask', { id: 'go', title: 'Install now?', type: { name: 'text' } }, `${row.id}:confirm:1`).then((value) => Asked.parse(value));
    expect(again.id).toBe(asked.id);

    expect(await send('runtime.stage', { version: '1.1.0' })).toMatchObject({ version: '1.1.0' });
    await expect(send('runtime.stage', { version: '9.9.9' })).rejects.toThrow('verified release notes');
    const backup = Backup.parse(await send('backup.make'));
    expect(existsSync(backup.file)).toBe(true);
    expect(await send('backup.list')).toHaveLength(1);
    await send('intake.hold', { what: 'work' });
    expect(intake.held()).toBe(true);
    expect(await send('drain.start', { soft: 1000 })).toEqual({ started: true });
    expect(await send('drain.status')).toMatchObject({ settled: true, left: 0 });
    await send('progress.report', { step: 'switch' });
    expect((await updates.view()).current?.state).toBe('starting');
    await send('update.heartbeat');
    await send('update.finish', { state: 'done', outcome: 'Updated to 1.1.0.' });
    expect(intake.held()).toBe(false);
    const done = await store.table('updates').get(row.id);
    expect(done?.state).toBe('done');
    expect((await updates.view()).actions.map((a) => a.id)).toEqual(['1.1.0:after']);
    // the audit
    expect((await store.table('updateCommands').find({ limit: 100 })).items.some((c) => c.command === 'backup.make' && c.ok)).toBe(true);
    // a finished update's token changes nothing more
    await expect(send('intake.hold')).rejects.toThrow('done');
    expect(existsSync(join(data, 'runtimes', '1.1.0', '.verified'))).toBe(true);
  });

  it('refuses a token from elsewhere, a capability it lacks and a command it does not know', async () => {
    const { updates, launcher } = await service({ feedUrl: feed('1.1.0'), launcher: true });
    await updates.check();
    const row = await updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN);
    await expect(callControl(updates.address ?? '', { id: '1', token: 'forged.token', command: 'facts.read' })).rejects.toThrow('not signed');
    const weak = updates.mint(row.id, ['read'], Date.now() + 60_000);
    await expect(callControl(updates.address ?? '', { id: '1', token: weak, command: 'backup.make' })).rejects.toThrow('needs backup');
    await expect(callControl(updates.address ?? '', { id: '1', token: weak, command: 'instance.start' })).rejects.toThrow('no command');
    await expect(callControl(updates.address ?? '', { id: '1', token: updates.mint('upd_none', ['read'], Date.now() + 60_000), command: 'facts.read' })).rejects.toThrow('no such update');
    expect(launcher?.requests).toHaveLength(1);
    await expect(updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN)).rejects.toThrow('under way');
  });

  it('only describes changes in a dry run, and lets holds lapse when the installer stops answering', async () => {
    const { updates, launcher, intake } = await service({ feedUrl: feed('1.1.0'), launcher: true });
    await updates.check();
    await updates.install({ version: '1.1.0', allowData: false, dryRun: true }, ADMIN);
    const token = installerToken(launcher?.requests[0]);
    expect(await callControl(updates.address ?? '', { id: '1', token, command: 'backup.make' })).toMatchObject({ dryRun: true, would: 'backup.make' });
    expect(intake.held()).toBe(false);
    const row2 = await updates.view();
    await callControl(updates.address ?? '', { id: '1', token, command: 'update.finish', args: { state: 'done' } });
    expect(row2.current?.dryRun).toBe(true);

    // a real hold that is never renewed
    const { updates: other, launcher: l2, intake: i2 } = await service({ feedUrl: feed('1.1.0'), launcher: true });
    await other.check();
    await other.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN);
    await callControl(other.address ?? '', { id: '1', token: installerToken(l2?.requests[0]), command: 'intake.hold', args: { what: 'work' } });
    expect(i2.held()).toBe(true);
    const realNow = Date.now;
    Date.now = () => realNow() + 10_000;
    try { other.lapse(); } finally { Date.now = realNow; }
    expect(i2.held()).toBe(false);
  });

  it('refuses to install without a launcher, an update not found, or capabilities beyond the standard set', async () => {
    const { updates } = await service({ feedUrl: feed('1.1.0') });
    await expect(updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN)).rejects.toThrow("isn't the update found");
    await updates.check();
    await expect(updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN)).rejects.toThrow('fnloom start');
    await expect(updates.rollback(ADMIN)).rejects.toThrow('fnloom start');
    await expect(updates.checkCompatibility()).rejects.toThrow('no checker');
  });

  it('marks an update nobody runs any more as interrupted, so it never blocks the next one', async () => {
    let running = true;
    const { updates, store, launcher } = await service({ feedUrl: feed('1.1.0'), launcher: true, answer: (command) => (command === 'updater.status' ? { running } : null) });
    await updates.check();
    const first = await updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN);
    // its installer still runs: the next waits
    await expect(updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN)).rejects.toThrow('under way');
    expect((await store.table('updates').get(first.id))?.state).toBe('approved');
    // the launcher restarted (or the installer was killed): the row is finished, the next one starts
    running = false;
    const second = await updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN);
    expect((await store.table('updates').get(first.id))?.state).toBe('interrupted');
    expect(second.id).not.toBe(first.id);
    // asked with the hub's own token
    expect(launcher?.requests.filter((r) => r.command === 'updater.status').length).toBeGreaterThan(0);

    // with no launcher at all, open rows end at start
    const { updates: alone, store: own } = await service({ feedUrl: feed('1.1.0') });
    await own.table('updates').insert({ id: 'upd_left', from: '1.0.0', to: '1.1.0', path: ['1.1.0'], state: 'stopping', step: 'Letting running work finish', rolling: false, by: ADMIN, startedAt: 1, dryRun: false, log: [] });
    await alone.reconcile();
    expect((await own.table('updates').get('upd_left'))?.state).toBe('interrupted');
  });

  it('starts one install when two are asked for at once', async () => {
    const { updates, store } = await service({ feedUrl: feed('1.1.0'), launcher: true });
    await updates.check();
    const results = await Promise.allSettled([
      updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN),
      updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await store.table('updates').find({ limit: 10 })).items).toHaveLength(1);
  });

  it('gives the old version an hour to finish at most what the release says, never past the two-hour limit', async () => {
    const { updates, data } = await service({ feedUrl: feed('1.1.0', { updater: { drainSoft: 600_000 } }), launcher: true });
    await updates.check();
    const row = await updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN);
    const plan = z.object({ timeouts: z.object({ drainSoft: z.number(), drainHard: z.number() }) }).parse(JSON.parse(readFileSync(join(data, 'updates', row.id, 'plan.json'), 'utf8')));
    expect(plan.timeouts).toEqual({ drainSoft: 600_000, drainHard: 7_200_000 });
    // this hub's own setting (1 s here) when the release says nothing; the hard limit doesn't follow it
    const { updates: plain, data: d2 } = await service({ feedUrl: feed('1.1.0'), launcher: true });
    await plain.check();
    const r2 = await plain.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN);
    expect(JSON.parse(readFileSync(join(d2, 'updates', r2.id, 'plan.json'), 'utf8'))).toMatchObject({ timeouts: { drainSoft: 1_000, drainHard: 7_200_000 } });
  });

  it('installs an installer that works on data directly only with its reason and a yes', async () => {
    const { updates } = await service({ feedUrl: feed('1.1.0', { updater: { capabilities: ['db.read'] } }), launcher: true });
    await updates.check();
    await expect(updates.install({ version: '1.1.0', allowData: true, dryRun: false }, ADMIN)).rejects.toThrow('without saying why');
    const { updates: why } = await service({ feedUrl: feed('1.1.0', { updater: { capabilities: ['db.read'], why: 'It counts your old notes.' } }), launcher: true });
    await why.check();
    expect((await why.view()).available).toMatchObject({ extraCapabilities: ['db.read'], updaterWhy: 'It counts your old notes.' });
    await expect(why.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN)).rejects.toThrow('more than it may have');
    expect((await why.install({ version: '1.1.0', allowData: true, dryRun: false }, ADMIN)).state).toBe('approved');
  });

  it('refuses to go back over a data change the version before cannot read, naming the copy', async () => {
    const { updates, store, data, launcher } = await service({ feedUrl: feed('1.1.0'), launcher: true });
    writeCurrent(data, { version: '1.0.0', path: join(data, 'runtimes', '1.0.0'), manifestSha256: 'm', since: 1, previous: { version: '0.9.0', path: '' } });
    await pastUpdate(store, data, '0.9.0', '1.0.0', true);
    const view = await updates.view();
    expect(view.rollback).toMatchObject({ ok: false, version: '0.9.0' });
    expect(view.rollback?.why).toContain('Old notes became documents.');
    expect(view.rollback?.why).toContain('before.sqlite');
    await expect(updates.rollback(ADMIN)).rejects.toThrow("isn't possible");
    expect(launcher?.requests.some((r) => r.command === 'runtime.rollback')).toBe(false);
  });

  it('goes back when only additions were made, and records a refusal from the launcher', async () => {
    const { updates, store, data, launcher } = await service({ feedUrl: feed('1.1.0'), launcher: true, answer: (command) => (command === 'runtime.rollback' ? new Error('there is no earlier version to go back to') : null) });
    writeCurrent(data, { version: '1.0.0', path: join(data, 'runtimes', '1.0.0'), manifestSha256: 'm', since: 1, previous: { version: '0.9.0', path: '' } });
    await pastUpdate(store, data, '0.9.0', '1.0.0', false);
    expect((await updates.view()).rollback).toEqual({ ok: true, version: '0.9.0' });
    await expect(updates.rollback(ADMIN)).rejects.toThrow("Couldn't go back");
    const asked = launcher?.requests.find((r) => r.command === 'runtime.rollback');
    expect(asked).toBeDefined();
    const rows = (await store.table('updates').find({ limit: 10 })).items.filter((r) => r.to === '0.9.0');
    expect(rows.map((r) => r.state)).toEqual(['failed']);
  });

  it('lists running runs and stops one, and marks actions done', async () => {
    const { updates, cancelled, store, queued } = await service({ feedUrl: feed('1.1.0') });
    await store.table('updateActions').insert({ id: 'v:a', version: 'v', action: { id: 'a', when: 'after', who: 'admin', blocking: true, text: 'Do it.' }, status: 'open' });
    await expect(updates.actionDone('v:a', true, ADMIN)).rejects.toThrow('needs doing');
    await updates.actionDone('v:a', false, ADMIN);
    await expect(updates.actionDone('nope', false, ADMIN)).rejects.toThrow('No such');
    await updates.stopWork(RUN, ADMIN);
    expect(cancelled).toEqual([RUN]);
    expect(await updates.activity()).toEqual([]);
    Object.assign(queued, { leased: 1, byType: { llm: 2 } });
    expect(await updates.activity()).toEqual([{ kind: 'model-call', id: 'model-calls', label: '2 model calls', stoppable: false }]);
  });

  it('runs a data step by id, sets clean-ups for later, and holds a contract step back while an older hub runs', async () => {
    let now = Date.now();
    let running = [{ boot: 'boot_1', version: '1.1.0' }, { boot: 'boot_0', version: '1.0.0' }];
    const ran: string[] = [];
    const step = (id: string, kind: 'data' | 'contract'): DataStep => ({ header: { id, rev: 1, kind, since: '1.1.0' }, run: () => { ran.push(id); return Promise.resolve(3); } });
    const steps = [step('test.notes-move', 'data'), step('test.notes-drop', 'contract')];
    const { updates } = await service({
      feedUrl: feed('1.1.0'), launcher: true,
      extra: { clock: () => now, steps: { list: () => steps, run: async (list) => Object.fromEntries(await Promise.all(list.map(async (s) => [s.header.id, await s.run()] as const))) }, instances: () => Promise.resolve(running) },
    });
    await updates.check();
    const row = await updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN);
    const token = updates.mint(row.id, ['read', 'migrate', 'progress'], now + 600_000);
    const send = (command: string, args: Record<string, Json> = {}): Promise<Json> => callControl(updates.address ?? '', { id: '1', token, command, args });
    expect(await send('hub.run_step', { step: 'test.notes-move' })).toEqual({ step: 'test.notes-move', ran: true, changed: 3 });
    await expect(send('hub.run_step', { step: 'nope' })).rejects.toThrow('no data step nope');
    await expect(send('hub.run_step', { step: 'test.notes-drop' })).rejects.toThrow('1.0.0 still runs');
    await expect(send('later.schedule', { steps: ['nope'] })).rejects.toThrow('no data step');
    expect(await send('later.schedule', { steps: ['test.notes-drop'] })).toEqual({ scheduled: ['test.notes-drop'] });
    // not before the probation, and not while the older hub runs
    await updates.runLater();
    now += 600_000;
    await updates.runLater();
    expect(ran).toEqual(['test.notes-move']);
    running = [{ boot: 'boot_1', version: '1.1.0' }];
    await updates.runLater();
    expect(ran).toEqual(['test.notes-move', 'test.notes-drop']);
    await updates.runLater();
    expect(ran).toHaveLength(2);
  });

  it('reads and changes data directly only with the capability, after a copy, and never a denied table', async () => {
    const { updates, store } = await service({ feedUrl: feed('1.1.0'), launcher: true });
    const sent: string[] = [];
    Object.defineProperty(store, 'updateSql', {
      value: {
        read: (sql: string) => { sent.push(sql); return Promise.resolve({ columns: ['n'], rows: [{ n: 1 }], truncated: false }); },
        write: (sql: string) => { sent.push(sql); return Promise.resolve({ changes: 2 }); },
      },
    });
    await updates.check();
    const row = await updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN);
    const token = updates.mint(row.id, ['read', 'backup', 'db.read', 'db.write', 'progress'], Date.now() + 600_000);
    const send = (command: string, args: Record<string, Json> = {}, with_ = token): Promise<Json> => callControl(updates.address ?? '', { id: '1', token: with_, command, args });
    await expect(send('db.query', { sql: 'select * from vaultValues' })).rejects.toThrow("can't be read");
    await expect(send('db.query', { sql: 'select 1; drop table runs' })).rejects.toThrow('one statement');
    expect(await send('db.query', { sql: 'select count(*) as n from sessions' })).toEqual({ columns: ['n'], rows: [{ n: 1 }], truncated: false });
    await expect(send('db.exec', { sql: "update sessions set title = 'x' where id = 'a'" })).rejects.toThrow('copy of your data');
    await send('backup.make');
    expect(await send('db.exec', { sql: "update sessions set title = 'x' where id = 'a'" })).toEqual({ changes: 2 });
    // never its own records, nor the company's update policy (an extension's rows)
    await expect(send('db.exec', { sql: "update updateCommands set ok = 1 where id = 'c'" })).rejects.toThrow("can't be changed");
    await expect(send('db.exec', { sql: "delete from extensionRows where extension = 'update-policy'" })).rejects.toThrow("can't be read or changed");
    await expect(send('db.exec', { sql: 'delete from runs' }, updates.mint(row.id, ['read', 'db.read'], Date.now() + 60_000))).rejects.toThrow('needs db.write');
    expect(sent).toEqual(['select count(*) as n from sessions', "update sessions set title = 'x' where id = 'a'"]);
    const audit = (await store.table('updateCommands').find({ limit: 100 })).items;
    expect(audit.some((c) => c.command === 'db.exec' && c.ok)).toBe(true);
  });

  it('lets an installer list, stop and update systems, and says moving one needs the handover', async () => {
    const did: string[] = [];
    const { updates } = await service({
      feedUrl: feed('1.1.0'), launcher: true,
      extra: { systems: { list: () => Promise.resolve([{ name: 'shop', version: '1.0.0' }]), stop: (name) => { did.push(`stop ${name}`); return Promise.resolve(); }, update: (name, version) => { did.push(`update ${name} ${version ?? ''}`); return Promise.resolve({ from: '1.0.0', to: version ?? '1.1.0' }); } } },
    });
    await updates.check();
    const row = await updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN);
    const token = updates.mint(row.id, ['read', 'systems', 'progress'], Date.now() + 600_000);
    const send = (command: string, args: Record<string, Json> = {}): Promise<Json> => callControl(updates.address ?? '', { id: '1', token, command, args });
    expect(await send('systems.list')).toEqual([{ name: 'shop', version: '1.0.0' }]);
    expect(await send('system.stop', { system: 'shop' })).toEqual({ stopped: 'shop' });
    expect(await send('system.update', { system: 'shop', version: '1.4.0' })).toEqual({ from: '1.0.0', to: '1.4.0' });
    await expect(send('system.move', { system: 'shop' })).rejects.toThrow('handover');
    expect(did).toEqual(['stop shop', 'update shop 1.4.0']);
  });

  it("follows the organization's policy: locked settings, versions, the window, the ceiling, and an approval after a dry run", async () => {
    let allows: PolicyAnswer = { ok: true };
    let open = false;
    const asked: UpdateApprovalRequest[] = [];
    const events: string[] = [];
    const policy: UpdatePolicy = {
      name: 'test',
      settings: () => ({ forced: { autoInstall: true }, locked: { locked: ['channel', 'autoInstall'], by: 'Set by IT' } }),
      allows: () => allows,
      window: () => (open ? { open: true } : { open: false, next: 1_900_000_000_000, why: 'Saturdays only' }),
      capabilities: () => undefined,
      blockOnWarn: () => true,
      approval: () => ({ required: true, dryRunFirst: true }),
      requestApproval: (request) => { asked.push(request); return Promise.resolve(); },
      source: () => ({ extraKeys: [] }),
      record: (event) => { events.push(event.name); },
    };
    const { updates, launcher, store } = await service({ feedUrl: feed('1.1.0'), launcher: true, extra: { policy: () => policy } });
    expect(updates.settings.autoInstall).toBe(true);
    await expect(updates.setSettings({ channel: 'beta' })).rejects.toThrow('Set by your organization: channel');
    await updates.setSettings({ check: true });
    await updates.check();
    const view = await updates.view();
    expect(view.policy).toMatchObject({ locked: { locked: ['channel', 'autoInstall'], by: 'Set by IT' }, window: { open: false, why: 'Saturdays only' }, approval: true });
    allows = { ok: false, why: 'pinned to 1.0.x' };
    expect((await updates.view()).policy?.notAllowed).toBe('pinned to 1.0.x');
    await expect(updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN)).rejects.toThrow('pinned to 1.0.x');
    allows = { ok: true };
    await expect(updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN)).rejects.toThrow('maintenance window');
    open = true;
    // a dry run first; the approvers see it once it finishes
    const dry = await updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN);
    expect(dry.dryRun).toBe(true);
    await expect(updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN)).rejects.toThrow('under way');
    const token = installerToken(launcher?.requests.find((r) => r.command === 'updater.run'));
    const plan = await callControl(updates.address ?? '', { id: '1', token, command: 'plan.read' });
    expect(plan).toMatchObject({ dryRun: true, blockOnWarn: true, confirmed: false });
    await callControl(updates.address ?? '', { id: '1', token, command: 'update.finish', args: { state: 'done', outcome: 'A dry run.' } });
    expect(asked.map((a) => a.id)).toEqual([dry.id]);
    await expect(updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN)).rejects.toThrow('waiting for your organization');
    await updates.decide(dry.id, { approved: true, by: ADMIN });
    const real = (await store.table('updates').find({ limit: 10 })).items.find((r) => !r.dryRun);
    expect(real?.state).toBe('approved');
    const realPlan = await callControl(updates.address ?? '', { id: '1', token: installerToken(launcher?.requests.filter((r) => r.command === 'updater.run')[1]), command: 'plan.read' });
    expect(realPlan).toMatchObject({ dryRun: false, confirmed: true });
    await expect(updates.decide(dry.id, { approved: true, by: ADMIN })).rejects.toThrow("isn't waiting");
    expect(events).toEqual(['update.approval-asked', 'update.approved', 'update.started']);
  });

  it('offers Restore backup when going back is refused, with what would be lost, and asks the launcher to put it back', async () => {
    const { updates, store, data, launcher } = await service({ feedUrl: feed('1.1.0'), launcher: true });
    writeCurrent(data, { version: '1.0.0', path: join(data, 'runtimes', '1.0.0'), manifestSha256: 'm', since: 1, previous: { version: '0.9.0', path: '' } });
    await pastUpdate(store, data, '0.9.0', '1.0.0', true);
    mkdirSync(join(data, 'backups'), { recursive: true });
    writeFileSync(join(data, 'backups', 'before.sqlite'), 'copy');
    const view = await updates.view();
    expect(view.rollback?.ok).toBe(false);
    expect(view.restore).toMatchObject({ backup: join(data, 'backups', 'before.sqlite'), version: '0.9.0' });
    await updates.restore(ADMIN);
    const asked = launcher?.requests.find((r) => r.command === 'backup.restore');
    expect(asked?.args).toMatchObject({ backup: join(data, 'backups', 'before.sqlite'), by: ADMIN });
  });

  it('keeps an update with an open blocking before-action from installing until it is done', async () => {
    const { updates, notified } = await service({ feedUrl: feed('1.1.0', { before: true }), launcher: true });
    await updates.check();
    const view = await updates.view();
    expect(view.actions.map((a) => [a.id, a.status])).toEqual([['1.1.0:export', 'open']]);
    expect(notified.some((n) => n.key === 'update-action:1.1.0:export')).toBe(true);
    await expect(updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN)).rejects.toThrow('Export your old notes.');
    await expect(updates.actionDone('1.1.0:export', true, ADMIN)).rejects.toThrow('needs doing');
    await updates.actionDone('1.1.0:export', false, ADMIN);
    await updates.check();
    expect((await updates.view()).actions).toEqual([]);
    expect((await updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN)).to).toBe('1.1.0');
  });

  it("backs up a database it can't copy itself the organization's way: a command, a webhook, or an admin's yes", async () => {
    let method: BackupMethod | undefined = { kind: 'command', command: process.execPath, args: ['-e', 'console.log("snapshot-7")'] };
    const policy: UpdatePolicy = {
      name: 'backups', settings: () => ({ forced: {}, locked: { locked: [], by: 'IT' } }), allows: () => ({ ok: true }), window: () => ({ open: true }),
      capabilities: () => undefined, blockOnWarn: () => false, approval: () => ({ required: false, dryRunFirst: false }), requestApproval: () => Promise.resolve(),
      source: () => ({ extraKeys: [] }), backup: () => method,
    };
    const hooks = createServer((request, response) => { response.writeHead(request.method === 'POST' ? 200 : 405, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'rds-42' })); });
    await new Promise<void>((resolve) => hooks.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise<void>((resolve) => { hooks.close(() => { resolve(); }); }));
    const address = hooks.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const { updates, store } = await service({ feedUrl: feed('1.1.0'), launcher: true, extra: { backup: undefined, policy: () => policy } });
    await updates.check();
    const row = await updates.install({ version: '1.1.0', allowData: false, dryRun: false }, ADMIN);
    const token = updates.mint(row.id, ['read', 'backup', 'ask', 'progress'], Date.now() + 600_000);
    const send = (command: string, args: Record<string, Json> = {}): Promise<Json> => callControl(updates.address ?? '', { id: '1', token, command, args });
    expect(await send('backup.make')).toEqual({ made: true, file: 'snapshot-7' });
    method = { kind: 'webhook', url: `http://127.0.0.1:${String(port)}/snap` };
    expect(await send('backup.make')).toEqual({ made: true, file: 'snapshot rds-42' });
    method = { kind: 'confirm' };
    const asked = z.object({ made: z.literal(false), confirm: z.string() }).parse(await send('backup.make'));
    await updates.answer(asked.confirm, true, ADMIN);
    expect(await send('person.answer', { ask: asked.confirm })).toEqual({ status: 'answered', answer: true });
    expect((await store.table('updates').get(row.id))?.backup).toContain(`confirmed by ${ADMIN}`);
    method = undefined;
    expect(await send('backup.make')).toMatchObject({ made: false });
  });

  it('answers each update Job on the control port only what it needs, and nothing to anyone else', async () => {
    const ca = makeAuthority('fnloom.test');
    const server = makeHubCertificate(ca, { ips: ['127.0.0.1'], names: ['localhost'] }, Date.now(), true);
    const client = makeHubCertificate(ca, { ips: [], names: ['precheck.fnloom.test'] }, Date.now(), true);
    const installer = makeHubCertificate(ca, { ips: [], names: ['installer.fnloom.test'] }, Date.now(), true);
    const clients = { 'precheck.fnloom.test': 'precheck', 'installer.fnloom.test': 'installer' } as const;
    const { updates } = await service({ feedUrl: feed('1.1.0'), extra: { settings: { baseUrl: '', keysFile: '', checkEvery: 60_000, drainSoft: 1_000, holdFor: 5_000, controlPath: '', launcher: '', controlPort: { port: 0, host: '127.0.0.1', tls: { ...server, ca: ca.cert }, clients } } } });
    const address = updates.controlPortAddress ?? '';
    const tls = { ...client, ca: ca.cert };
    expect(await callControlTls(address, tls, { id: '1', token: CLUSTER_TOKEN, command: 'instance.health' })).toMatchObject({ ok: true, version: '1.0.0' });
    expect(await callControlTls(address, tls, { id: '1', token: CLUSTER_TOKEN, command: 'facts.read' })).toMatchObject({ hub: { version: '1.0.0' } });
    await expect(callControlTls(address, tls, { id: '1', token: CLUSTER_TOKEN, command: 'intake.hold' })).rejects.toThrow('only reads');
    // the precheck can't start an install, nor send a token's commands; the installer Job may ask to begin (this hub isn't on a cluster)
    await expect(callControlTls(address, tls, { id: '1', token: CLUSTER_TOKEN, command: 'update.begin' })).rejects.toThrow('only reads');
    await expect(callControlTls(address, tls, { id: '1', token: updates.mint('upd_x', ['read', 'intake'], Date.now() + 60_000), command: 'intake.hold' })).rejects.toThrow('only reads');
    await expect(callControlTls(address, { ...installer, ca: ca.cert }, { id: '1', token: CLUSTER_TOKEN, command: 'update.begin' })).rejects.toThrow('container platform');
    // a hub pod's own certificate, signed by the same authority, is no update Job
    await expect(callControlTls(address, { ...server, ca: ca.cert }, { id: '1', token: CLUSTER_TOKEN, command: 'instance.health' })).rejects.toThrow('only the update Jobs');
    const stranger = makeAuthority('localhost');
    const strangerCert = makeHubCertificate(stranger, { ips: ['127.0.0.1'], names: ['localhost'] }, Date.now(), true);
    await expect(callControlTls(address, { ...strangerCert, ca: ca.cert }, { id: '1', token: CLUSTER_TOKEN, command: 'instance.health' }, 5_000)).rejects.toThrow();
  });

  it("starts a cluster's install for its installer Job only when no person is needed, and never says go ahead unchecked", async () => {
    const ca = makeAuthority('fnloom.test');
    const server = makeHubCertificate(ca, { ips: ['127.0.0.1'], names: ['localhost'] });
    const job = { ...makeHubCertificate(ca, { ips: [], names: ['installer.fnloom.test'] }, Date.now(), true), ca: ca.cert };
    const cluster = (feedUrl: string) => service({ feedUrl, extra: { settings: {
      baseUrl: feedUrl, keysFile: '', checkEvery: 60_000, drainSoft: 1_000, holdFor: 5_000, controlPath: '', launcher: '', platform: 'kubernetes',
      controlPort: { port: 0, host: '127.0.0.1', tls: { ...server, ca: ca.cert }, clients: { 'installer.fnloom.test': 'installer' } },
    } } });
    // data changes (and "Install them too" isn't ticked): the Job stops and says so, and nothing starts
    const changing = await cluster(feed('1.1.0', { destructive: true }));
    await expect(callControlTls(changing.updates.controlPortAddress ?? '', job, { id: '1', token: CLUSTER_TOKEN, command: 'update.begin' })).rejects.toThrow('changes your data');
    expect((await changing.store.table('updates').find({ limit: 5 })).items).toEqual([]);
    // a release's own installer waits for a person too
    const custom = await cluster(feed('1.1.0', { updater: { kind: 'custom', capabilities: ['read'], why: 'Moves files.' } }));
    await expect(callControlTls(custom.updates.controlPortAddress ?? '', job, { id: '1', token: CLUSTER_TOKEN, command: 'update.begin' })).rejects.toThrow('its own installer');
    // nothing a person must decide: it starts, but with no check here the installer's own check still asks when it warns
    const plain = await cluster(feed('1.1.0'));
    const begun = z.object({ update: z.string(), token: z.string().min(1) }).parse(await callControlTls(plain.updates.controlPortAddress ?? '', job, { id: '1', token: CLUSTER_TOKEN, command: 'update.begin' }));
    expect(JSON.parse(readFileSync(join(plain.data, 'updates', begun.update, 'plan.json'), 'utf8'))).toMatchObject({ confirmed: false });
  });

  it("answers a launcher's commands on a cluster only after its own checks: the update, a dry run, a key, the audit", async () => {
    const feedUrl = feed('1.1.0');
    const { updates, store } = await service({ feedUrl, extra: { settings: { baseUrl: feedUrl, keysFile: '', checkEvery: 60_000, drainSoft: 1_000, holdFor: 5_000, controlPath: '', launcher: '', platform: 'kubernetes' } } });
    const now = Date.now();
    await store.table('updates').insert({ id: 'upd_k', from: '1.0.0', to: '1.1.0', path: ['1.1.0'], state: 'approved', rolling: false, by: 'automatically', startedAt: now, dryRun: false, log: [] });
    await store.table('updates').insert({ id: 'upd_dry', from: '1.0.0', to: '1.1.0', path: ['1.1.0'], state: 'approved', rolling: false, by: 'automatically', startedAt: now, dryRun: true, log: [] });
    await store.table('updates').insert({ id: 'upd_old', from: '1.0.0', to: '1.1.0', path: ['1.1.0'], state: 'done', rolling: false, by: 'automatically', startedAt: now, dryRun: false, log: [] });
    const caps = ['read', 'instances', 'frontdoor', 'progress'] as const;
    const send = (update: string, command: string, extra: { key?: string; dryRun?: boolean } = {}): Promise<Json> =>
      callControl(updates.address ?? '', { id: '1', token: updates.mint(update, [...caps], now + 600_000), command, args: { version: '1.1.0' }, ...extra });
    // a dry run is never taken as the real thing
    expect(await send('upd_dry', 'instance.start')).toMatchObject({ dryRun: true, would: 'instance.start' });
    expect(await send('upd_k', 'instance.start', { dryRun: true })).toMatchObject({ dryRun: true });
    // a finished update's token starts nothing, nor does one for no update
    await expect(send('upd_old', 'instance.start')).rejects.toThrow('this update is done');
    await expect(send('upd_none', 'instance.start')).rejects.toThrow('no such update');
    // a hub's own commands stay the hub's
    await expect(send('upd_k', 'updater.run')).rejects.toThrow("hub's own");
    // the real one is answered, recorded, and a key sent again answers what it answered, but only for the same command
    expect(await send('upd_k', 'instance.start', { key: 'upd_k:switch:1' })).toMatchObject({ status: 'platform' });
    expect((await store.table('updateCommands').find({ where: { update: 'upd_k' }, limit: 20 })).items.filter((c) => c.command === 'instance.start' && !c.dryRun)).toHaveLength(1);
    expect(await send('upd_k', 'frontdoor.switch', { key: 'upd_k:switch:1' })).toHaveProperty(['request', 'service']);
  });

  it('answers what anyone may ask in chat: the version, an update found (admins), and release notes', async () => {
    const { updates } = await service({ feedUrl: feed('1.1.0') });
    await updates.check();
    expect(await updates.status(false)).toEqual({ version: '1.0.0', automatic: false, actions: [] });
    expect((await updates.status(true)).available).toMatchObject({ version: '1.1.0', title: 'New things', changesData: false });
    expect(updates.notes({ version: '1.1.0' }).notes.map((n) => n.version)).toEqual(['1.1.0']);
    expect(updates.notes({ since: '1.0.0' }).notes.map((n) => n.version)).toEqual(['1.1.0']);
    expect(updates.notes({}).notes).toEqual([]);
  });
});
