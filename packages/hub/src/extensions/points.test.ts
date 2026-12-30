/**
 * Every extension point, through a whole hub on a free port with the test extension (`test-fixtures/`): each point is
 * registered and used, and what the license doesn't grant stays off. Other modules are fakes.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client } from '@ayepi/core';
import { ActorId, ContextSourceId, exportLicenseKey, InstanceName, SourceAuditId, HubMcpId, hubWebSpec, PERSONAL_CAPABILITIES, QualifiedName, signLicense, SystemName, VaultName, VaultUseId, type HubWebSpec } from '@fnloom/core';
import { AUDIT_EVENTS, type AuditEventName } from '../bus.ts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SETUP_FILE } from '../api/auth.ts';
import { fakeModules, recordingPush, testSettings } from '../api/testing/rig.ts';
import type { HubSettings } from '../boot/env.ts';
import type { RunningHub } from '../boot/index.ts';
import { startHub } from '../boot/start.ts';
import { makeLogger } from '../boot/log.ts';
import { openSqliteStore } from '../store/sqlite.ts';
import type { LogRecord } from '@ayepi/log';
import { memoryLog } from '../testing.ts';
import type { MetricsServices } from '../metrics/index.ts';
import { prepareExtensions } from './load.ts';
import { recorded, TEST_NOTES, testExtension } from './test-fixtures/test-extension.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-ext-'));
const record = recorded();
const logged = memoryLog();
let hub: RunningHub | undefined;
const running = (): RunningHub => { if (hub === undefined) throw new Error('the hub did not start'); return hub; };
let replacedStoreOpened = 0;
/** The metrics services the extension's replacement module gives. */
const REPLACED_METRICS: MetricsServices = {
  calls: { begin: () => Promise.reject(new Error('replaced')), get: () => Promise.resolve(undefined), list: () => Promise.resolve({ items: [] }) },
  fns: { settled: () => Promise.resolve(), metrics: () => Promise.resolve([]), days: () => Promise.resolve([]) },
};

function settingsFor(data: string): HubSettings {
  const base = testSettings();
  const web = join(data, 'web');
  mkdirSync(web, { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>fnloom</title>');
  return {
    ...base,
    extensionsEnv: { ...base.extensionsEnv, FNLOOM_STORE: 'test-driver', FNLOOM_QUEUE: 'test-queue', FNLOOM_MARKETPLACE_URL: 'http://127.0.0.1:9/index.json' },
    hubEnv: { ...base.hubEnv, FNLOOM_DATA: data, FNLOOM_DB_FILE: ':memory:', FNLOOM_KEYS_FILE: join(data, 'keys.json'), FNLOOM_FILES_DIR: join(data, 'files'), FNLOOM_LOG_DIR: join(data, 'logs') },
    httpEnv: { ...base.httpEnv, FNLOOM_WEB_DIST: web },
    logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    resourcesEnv: { ...base.resourcesEnv, FNLOOM_CONTENT_AT: 'test-files' },
    authEnv: { ...base.authEnv, FNLOOM_ADMIN_EMAIL: undefined, FNLOOM_ADMIN_PASSWORD: undefined },
  };
}

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('not a key pair');
  const license = await signLicense({
    customer: 'Example Co', seats: 10, capabilities: ['audit.export', 'store.test-driver', 'files.test-files', 'queue.test-queue'],
    issued: '2026-12-01T00:00:00Z', expires: '2999-01-01T00:00:00Z',
  }, pair.privateKey);
  const extension = testExtension(await exportLicenseKey(pair.publicKey), record, {
    // replaced modules: the metrics module (the hub serves the extension's), and the store module (used only when
    // FNLOOM_STORE is sqlite, so it must not open here)
    replace: {
      store: (options) => { replacedStoreOpened += 1; return openSqliteStore(options); },
      metrics: () => ({ services: REPLACED_METRICS }),
    },
  });
  const extensions = await prepareExtensions([extension], {
    env: { TEST_EXTENSION_LICENSE: license, TEST_EXTENSION_GREETING: 'hi from the extension' }, hubKeys: new Set(), now: Date.now(), log: logged.log,
  });
  hub = await startHub({
    settings: settingsFor(dir), port: 0, log: logged.log, pushSender: recordingPush(), extensions,
    keyMaker: { secret: () => `secret-${Math.random().toString(36).padEnd(40, '0')}`, vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    modules: fakeModules({
      catalog: { manifest: () => Promise.resolve(undefined) },
      models: { roles: { list: () => Promise.resolve([]) } },
      link: { connections: { stopAll: () => Promise.resolve() }, supervisor: { startAll: () => Promise.resolve(), stopAll: () => Promise.resolve() } },
    }),
  });
});

afterAll(async () => {
  await hub?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const api = () => client<HubWebSpec>({ baseUrl: `${running().url}/api`, manifest: hubWebSpec, validate: hubWebSpec });

describe('extension points', () => {
  it('turns on what the license grants, and the hub reads it as one Capabilities', () => {
    expect(running().services.capabilities.list()).toEqual([...PERSONAL_CAPABILITIES, 'audit.export', 'files.test-files', 'queue.test-queue', 'store.test-driver'].sort());
    // telemetry.export the extension can turn on, but the license doesn't grant it
    expect(running().services.capabilities.has('telemetry.export')).toBe(false);
    expect(running().services.capabilities.seats).toBe(10);
    // modules and extensions read a view that can't check licenses again (only the loader can, with the hub's clock)
    expect('refresh' in running().services.capabilities).toBe(false);
    expect(Object.isFrozen(running().services.capabilities)).toBe(true);
  });

  it('opens the store on the extension\'s driver, and builds its extra module with its settings', () => {
    expect(record.storeOpened).toBe(1);
    expect(replacedStoreOpened).toBe(0);
    expect(running().services.metrics).toBe(REPLACED_METRICS);
    expect(record.stages).toContain('work.up:true');
    expect(record.settings).toMatchObject({ test: { TEST_EXTENSION_GREETING: 'hi from the extension' } });
  });

  it('makes its own table with the hub tables, read and written through the store (in transactions too)', async () => {
    const { store } = running().services;
    await store.tx(async (tx) => { await tx.extensionTable(TEST_NOTES).put({ id: 'n1', at: 1, text: 'hello' }); });
    expect(await store.extensionTable(TEST_NOTES).get('n1')).toEqual({ id: 'n1', at: 1, text: 'hello' });
    expect((await store.extensionTable(TEST_NOTES).find({ order: [['at', 'desc']], limit: 5 })).items).toHaveLength(1);
  });

  it('lists the extension for the app and serves its web bundle', async () => {
    await expect(api().call('extensions')).resolves.toEqual([{
      name: 'test-extension', version: '1.2.3', webBundle: '/extensions/test-extension/bundle.js', capabilities: ['audit.export', 'store.test-driver', 'files.test-files', 'queue.test-queue'],
    }]);
    const bundle = await fetch(`${running().url}/extensions/test-extension/bundle.js`);
    expect(bundle.status).toBe(200);
    expect(bundle.headers.get('content-type')).toMatch(/javascript/);
    expect(await bundle.text()).toContain('export const loaded = true');
    // nothing outside the bundle's folder
    expect((await fetch(`${running().url}/extensions/test-extension/..%2Ftest-extension.ts`)).status).not.toBe(200);
    expect(await (await fetch(`${running().url}/extensions/nobody/bundle.js`)).text()).not.toContain('export const loaded');
    // never a dotfile in the folder, however it is spelled
    for (const path of ['.secret', '%2Esecret', 'x/../.secret', '.%2E/web/bundle.js']) {
      expect(await (await fetch(`${running().url}/extensions/test-extension/${path}`)).text()).not.toContain('not for browsers');
    }
  });

  it('serves its API slice in the hub\'s spec, its route and its identity provider\'s route', async () => {
    const greeting = await fetch(`${running().url}/api/testGreeting`);
    expect(await greeting.json()).toEqual({ greeting: 'hi from the extension' });
    expect(await (await fetch(`${running().url}/auth/test-sign-in`)).text()).toBe('test sign-in');
    expect(running().services.api.signIns.list().map((one) => one.name)).toEqual(['password', 'test-sign-in']);
    const metrics = await (await fetch(`${running().url}/test-metrics`)).text();
    expect(metrics).toContain('# TYPE fnloom_info gauge');
    expect(metrics).toMatch(/fnloom_info\{version="[^"]+"\} 1/);
    expect(metrics).toMatch(/fnloom_http_requests_total\{route="extensions",method="GET",status="2xx"\} \d/);
    expect(metrics).toContain('fnloom_queue_depth{queue="work"} 0');
  });

  it('starts its exporter, adds its job and model-call hook, its marketplace source and its log transport', async () => {
    expect(record.stages).toContain('exporter.start');
    expect(record.telemetry).toBe(running().services.telemetry);
    expect(running().extensions.jobs.names()).toEqual(['update.check', 'update.auto', 'update.later', 'content.uploads.sweep', 'auth.sessions.sweep', 'license.check', 'context.sources.sync', 'test.job', 'retention.sweep']);
    await running().extensions.jobs.runNow('test.job');
    expect(record.jobs).toHaveLength(1);
    expect(running().extensions.modelHooks.names()).toEqual(['vault.mask', 'test-policy', 'budget', 'records']);
    expect(running().extensions.modelDefaults.names()).toEqual(['test-default']);
    expect(await running().extensions.modelDefaults.choose({ actor: ActorId.parse('act_defaulted') })).toEqual({ model: 'defaulted-model' });
    const found = await running().extensions.marketplace.search({ text: 'test', limit: 10 });
    expect(found.listings).toEqual([expect.objectContaining({ name: 'test-system', source: 'test-source' })]);
    // the public index isn't reachable in a test: its problem is said, the other source still answers
    expect(found.problems).toEqual([expect.objectContaining({ source: 'public' })]);
    // a log transport joins the logger the hub makes (here the test gives its own logger, so it is made apart)
    const transport = testExtension('unused', record).telemetry?.logTransports?.[0];
    if (transport === undefined) throw new Error('no log transport');
    makeLogger(settingsFor(dir), undefined, undefined, [transport(settingsFor(dir))]).info('test.logged', { n: 1 });
    expect(record.logs.map((one) => one.msg)).toContain('test.logged');
  });

  it('tells its audit listeners every auditable event, and sees admin calls in every slice, reads told from changes', async () => {
    const tokens = await api().call('createAdmin', { email: 'admin@example.com', name: 'Admin', password: 'correct horse battery', setup: readFileSync(join(dir, SETUP_FILE), 'utf8') });
    const as = { headers: { authorization: `Bearer ${tokens.access}` } };
    await expect(api().call('signIn', { email: 'admin@example.com', password: 'wrong password!!' })).rejects.toMatchObject({ status: 401 });
    await api().call('signIn', { email: 'admin@example.com', password: 'correct horse battery' });
    // admin-only endpoints of the identity, settings, models and admin slices (the middleware the systems plugin binds)
    await api().call('setHubName', { name: 'Test hub' }, as);
    await api().call('setProxyTrust', { proxies: 1 }, as);
    await api().call('modelRoles', {}, as);
    await api().call('budgets', {}, as);
    // a person changing their own password (the password sign-in's session is signed out by it)
    await api().call('changePassword', { current: 'correct horse battery', password: 'a new horse battery' }, as);
    const of = <E extends AuditEventName>(event: E) => record.audit.filter((one) => one.event === event).map((one) => one.data);
    // making the first admin signs them in, then the password sign-in
    // the password sign-in and its refusal carry the address they came from, as admin calls do
    expect(of('auth.signed-in')).toMatchObject([{ method: 'password', user: tokens.user.id }, { method: 'password', user: tokens.user.id, from: '127.0.0.1' }]);
    expect(of('auth.sign-in-refused')).toMatchObject([{ method: 'password', reason: 'wrong password', from: '127.0.0.1' }]);
    const from = '127.0.0.1';
    expect(of('admin.action')).toEqual(expect.arrayContaining([
      { by: tokens.user.id, endpoint: 'setHubName', read: false, from }, { by: tokens.user.id, endpoint: 'setProxyTrust', read: false, from },
      { by: tokens.user.id, endpoint: 'modelRoles', read: true, from }, { by: tokens.user.id, endpoint: 'budgets', read: true, from },
    ]));
    // the rest are emitted by modules this test fakes, or by an extension (a role change by a People admin page): the
    // subscribe point reaches them
    const bus = running().services.bus;
    bus.publish('permission.changed', { by: tokens.user.id, change: { kind: 'role', user: tokens.user.id, role: 'admin' } });
    bus.publish('vault.used', { use: { id: VaultUseId.parse('vus_1'), entry: VaultName.parse('api_key'), action: 'use', actor: tokens.user.id, at: 1 } });
    bus.publish('model.call', { modality: 'chat', provider: 'p', model: 'm', status: 'refused', cost: 0, tokens: 0, refused: 'not here' });
    bus.publish('mcp.call', { mcp: HubMcpId.parse('mcp_1'), fn: 'hub/search_fns', actor: tokens.user.id, refused: 'rate' });
    bus.publish('context.decision', { by: tokens.user.id, on: 'status', decision: 'hide', items: [{ id: 'notes/a', status: 'hidden' }] });
    bus.publish('source.audit', { id: SourceAuditId.parse('sau_1'), source: ContextSourceId.parse('csr_1'), at: 1, by: tokens.user.id, action: 'paused', note: 'Paused.' });
    bus.publish('worker.joined', { worker: 'w1', id: 'wk_1', placement: 'remote', identity: 'token:t1', pools: ['cpu'], version: '1' });
    bus.publish('worker.refused', { id: 'wk_2', placement: 'remote', why: 'wrong token' });
    bus.publish('worker.task', { task: 'tsk_1', pool: 'cpu', ranOn: 'worker', worker: 'w1', placement: 'remote', wallMs: 5, bytesIn: 1, bytesOut: 1 });
    bus.publish('worker.task.poisoned', { task: 'tsk_2', item: 'i1', pool: 'cpu', error: 'ended its worker twice' });
    bus.publish('worker.left', { worker: 'w1', id: 'wk_1', placement: 'remote', identity: 'token:t1' });
    bus.publish('record.refs', { type: QualifiedName.parse('tasks/Board'), id: 'rec_1', outcome: 'refused', refs: [], reason: 'named by tasks', by: tokens.user.id });
    bus.publish('system.audit', { system: SystemName.parse('tasks'), instance: InstanceName.parse('main'), caller: tokens.user.id, action: 'task.state', target: { type: 'tasks/task', id: 't1' }, at: 1 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(of('auth.password-changed')).toEqual([{ user: tokens.user.id, signedOut: 1, from: '127.0.0.1' }]);
    expect(new Set(record.audit.map((one) => one.event))).toEqual(new Set(Object.keys(AUDIT_EVENTS)));
    await expect(api().call('hubCapabilities', as)).resolves.toMatchObject({ seats: 10, notices: [] });
  });

  it('takes a key with its key sign-in prefix instead of a sign-in, within its scopes', async () => {
    const key = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
    // the admin exists from the test before: the key runs as them
    await expect(api().call('hubCapabilities', key('tst_good'))).resolves.toMatchObject({ seats: 10 });
    await expect(api().call('setHubName', { name: 'Named by a key' }, key('tst_good'))).resolves.toBeDefined();
    await expect(api().call('budgets', {}, key('tst_good'))).rejects.toMatchObject({ status: 403 });
    await expect(api().call('hubCapabilities', key('tst_wrong'))).rejects.toMatchObject({ status: 401 });
    // a token without the prefix is a JWT, checked as before
    await expect(api().call('hubCapabilities', key('not-a-jwt'))).rejects.toMatchObject({ status: 401 });
    // the sign-in slice never takes a key, whatever its scopes
    for (const endpoint of ['me', 'signOut'] as const) await expect(api().call(endpoint, key('tst_good'))).rejects.toMatchObject({ status: 403 });
    // the public sign-in calls never read a bearer token: a key with them is no sign-in
    await expect(api().call('refresh', { refresh: 'x' }, key('tst_good'))).rejects.toMatchObject({ status: 401 });
    // a key sign-in whose capability is off: refused before it is asked
    await expect(api().call('hubCapabilities', key('off_anything'))).rejects.toMatchObject({ status: 401 });
    record.keys.splice(4);
    expect(record.keys).toEqual([{ endpoint: 'hubCapabilities', from: '127.0.0.1' }, { endpoint: 'setHubName', from: '127.0.0.1' }, { endpoint: 'budgets', from: '127.0.0.1' }, { endpoint: 'hubCapabilities', from: '127.0.0.1' }]);
  });
});

describe('a key whose account can\'t use the hub now', () => {
  const key = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
  const actorsTable = () => {
    if (hub === undefined) { throw new Error('the hub did not start'); }
    return hub.services.store.table('actors');
  };

  it('is refused while its account is turned off, and taken again once it is back: the account is read on every call', async () => {
    const actors = actorsTable();
    const admin = (await actors.find({ where: { kind: 'user' }, limit: 50 })).items.find((one) => one.kind === 'user' && one.role === 'admin');
    if (admin === undefined) { throw new Error('no admin'); }
    await expect(api().call('hubCapabilities', key('tst_good'))).resolves.toMatchObject({ seats: 10 });
    await actors.update(admin.id, { disabled: true });
    try {
      await expect(api().call('hubCapabilities', key('tst_good'))).rejects.toMatchObject({ status: 401, code: 'KEY_REFUSED' });
      await expect(api().call('hubCapabilities', key('tst_good'))).rejects.toThrow(/account can/);
    } finally {
      await actors.update(admin.id, { disabled: false });
    }
    await expect(api().call('hubCapabilities', key('tst_good'))).resolves.toMatchObject({ seats: 10 });
  });

  it('is refused for someone other than the owner while the hub is for one person (a service account kept after its license lapsed)', async () => {
    const actors = actorsTable();
    await actors.insert({ id: ActorId.parse('act_kept_service'), kind: 'user', name: 'Kept service', about: '', email: 'service@example.com', role: 'member', createdAt: 2, disabled: false });
    try {
      await expect(api().call('hubCapabilities', key('tst_member'))).rejects.toMatchObject({ status: 401, code: 'KEY_REFUSED' });
      await expect(api().call('hubCapabilities', key('tst_member'))).rejects.toThrow(/account can/);
    } finally {
      await actors.remove(ActorId.parse('act_kept_service'));
    }
  });
});

describe('log transports', () => {
  it('join the logger the hub makes, so every record reaches them', async () => {
    const records: LogRecord[] = [];
    const data = mkdtempSync(join(tmpdir(), 'harness-ext-log-'));
    const extensions = await prepareExtensions([{
      name: 'log-test', version: '1.0.0', telemetry: { logTransports: [() => ({ name: 'log-test', write: (record) => { records.push(record); } })] },
    }], { env: {}, hubKeys: new Set(), now: Date.now(), log: memoryLog().log });
    const base = settingsFor(data);
    // no `log` given: the hub makes its own logger, with the extension's transport (and the console's, kept quiet here)
    const quiet = { ...base, logEnv: { ...base.logEnv, FNLOOM_LOG_LEVEL: 'warn' as const }, extensionsEnv: { ...base.extensionsEnv, FNLOOM_STORE: 'sqlite', FNLOOM_QUEUE: 'store' }, resourcesEnv: { ...base.resourcesEnv, FNLOOM_CONTENT_AT: 'files' } };
    const started = await startHub({
      settings: quiet, port: 0, pushSender: recordingPush(), extensions,
      keyMaker: { secret: () => `secret-${Math.random().toString(36).padEnd(40, '0')}`, vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
      modules: fakeModules({
        catalog: { manifest: () => Promise.resolve(undefined) },
        link: { connections: { stopAll: () => Promise.resolve() }, supervisor: { startAll: () => Promise.resolve(), stopAll: () => Promise.resolve() } },
      }),
    });
    try {
      started.services.log.warn('test.through-the-hub', { n: 1 });
      expect(records.map((one) => one.msg)).toContain('test.through-the-hub');
    } finally {
      await started.stop();
      rmSync(data, { recursive: true, force: true });
    }
  });
});
