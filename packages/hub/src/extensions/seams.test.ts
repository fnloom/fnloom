/**
 * The seams on their own: telemetry's Prometheus text, the job scheduler, the marketplace's public index, identity
 * providers and the choice of store driver, files store and queue backend by name and capability.
 */
import { CapabilitySet, personalCapabilities } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { IdentityProviders, passwordProvider } from '../api/identity-providers.ts';

import { storeQueueBackend } from '../execution/queue-backends.ts';
import { JobScheduler } from '../jobs/index.ts';
import { Marketplace, publicMarketplaceSource } from '../marketplace/index.ts';
import { fsFilesBackend, openContentFiles } from '../resources/storage.ts';
import { sqliteDriver } from '../store/sqlite.ts';
import { createTelemetry, routeClass } from '../telemetry/index.ts';
import { fnLabel } from '../telemetry/instrument.ts';
import { memoryLog, testStore } from '../testing.ts';
import { bundlePath, bundleUrl, openJobQueue, replacedModules, storeFactory } from './host.ts';
import type { LoadedExtension } from './index.ts';
import type { HubModules } from '../boot/index.ts';
import type { MetricsServices } from '../metrics/index.ts';
import { fakeModules, testSettings } from '../api/testing/rig.ts';
import { VaultGuard } from '../vault/guard.ts';

describe('telemetry', () => {
  it('renders the hub metrics in the Prometheus text format, with stable names and bounded labels', async () => {
    const { registry, metrics } = createTelemetry();
    metrics.info.set({ version: '1.0.0' }, 1);
    metrics.runs.inc({ system: 'hub', fn: 'hub/chat', status: 'done' });
    metrics.runs.inc({ system: 'hub', fn: 'hub/chat', status: 'done' });
    metrics.runSeconds.observe({ system: 'hub', status: 'done' }, 0.3);
    registry.collect(() => { metrics.queueDepth.set({ queue: 'work' }, 7); });
    const text = await registry.render();
    expect(text).toContain('# TYPE fnloom_runs_total counter');
    expect(text).toContain('fnloom_runs_total{system="hub",fn="hub/chat",status="done"} 2');
    expect(text).toContain('fnloom_run_duration_seconds_bucket{system="hub",status="done",le="0.5"} 1');
    expect(text).toContain('fnloom_run_duration_seconds_bucket{system="hub",status="done",le="0.25"} 0');
    expect(text).toContain('fnloom_run_duration_seconds_count{system="hub",status="done"} 1');
    expect(text).toContain('fnloom_queue_depth{queue="work"} 7');
    expect(text).toContain('fnloom_info{version="1.0.0"} 1');
    // a fn a person saved on the hub never becomes a label of its own
    expect([fnLabel('hub/chat', new Set(['hub/chat'])), fnLabel('hub/triage_ticket', new Set(['hub/chat'])), fnLabel('fs/read', new Set())]).toEqual(['hub/chat', 'llm:saved', 'fs/read']);
    expect([routeClass('/api/me'), routeClass('/mcp/x'), routeClass('/s/x/page'), routeClass('/extensions/a/b.js')]).toEqual(['api', 'mcp', 'app', 'extensions']);
  });
});

describe('scheduled jobs', () => {
  it('refuse a taken name or a too-short interval, and never overlap a run', async () => {
    const jobs = new JobScheduler(memoryLog().log);
    let release: () => void = () => undefined;
    let runs = 0;
    jobs.add({ name: 'slow', every: 60_000, run: () => { runs += 1; return new Promise((resolve) => { release = resolve; }); } });
    expect(() => { jobs.add({ name: 'slow', every: 60_000, run: () => Promise.resolve() }); }).toThrow(/already/);
    expect(() => { jobs.add({ name: 'fast', every: 10, run: () => Promise.resolve() }); }).toThrow(/1000/);
    const first = jobs.runNow('slow');
    await expect(jobs.runNow('slow')).resolves.toBe(false);
    release();
    await expect(first).resolves.toBe(true);
    expect(runs).toBe(1);
    await jobs.stop();
  });
});

describe('marketplace', () => {
  it('searches the public marketplace, and leaves out a source whose capability is off', async () => {
    const index = { systems: [{ name: 'notes', description: 'Keep notes', install: { type: 'npm', spec: 'notes-system@1.0.0' } }] };
    let fetched = 0;
    const asked: string[] = [];
    const source = publicMarketplaceSource({ url: 'https://index.example/hub/v1/', fetch: (input) => { fetched += 1; asked.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url); return Promise.resolve(Response.json(index)); } });
    const market = new Marketplace([source, { name: 'private', capability: 'marketplace.private', search: () => Promise.resolve([]) }], (name) => personalCapabilities().has(name));
    expect(market.sources().map((one) => one.name)).toEqual(['public']);
    const found = await market.search({ text: 'notes', limit: 5 });
    expect(found.listings).toEqual([expect.objectContaining({ name: 'notes', install: { type: 'npm', spec: 'notes-system@1.0.0' }, reviewed: false, source: 'public' })]);
    expect(asked).toEqual(['https://index.example/hub/v1/systems?q=notes&limit=5']);
    // the same words again are answered from what it kept
    await market.search({ text: 'notes', limit: 5 });
    expect(fetched).toBe(1);
  });
});

describe('identity providers', () => {
  it('serve only the providers whose capability is on', () => {
    const providers = new IdentityProviders([passwordProvider, { name: 'saml', capability: 'sso.saml', routes: [{ serve: () => Promise.resolve(false) }] }], (name) => personalCapabilities().has(name));
    expect(providers.list().map((one) => one.name)).toEqual(['password']);
    expect(providers.routes()).toEqual([]);
    expect(() => { providers.add(passwordProvider); }).toThrow(/already/);
  });

  it('gather the sign-in page buttons, labels and whether one takes over sign-in, from the providers that are on', () => {
    const acme = { id: 'acme', label: 'Acme', href: '/auth/acme/start' };
    const on = new IdentityProviders([passwordProvider, { name: 'oidc', capability: 'sso.oidc', options: () => [acme], takesOverPasswords: () => true }], (name) => name === 'sso.oidc');
    expect(on.options()).toEqual([acme]);
    expect(on.takesOverPasswords()).toBe(true);
    expect(on.label('acme')).toBe('Acme');
    expect(on.label('gone')).toBe('gone');
    const off = new IdentityProviders([passwordProvider, { name: 'oidc', capability: 'sso.oidc', options: () => [acme], takesOverPasswords: () => true }], (name) => personalCapabilities().has(name));
    expect(off.options()).toEqual([]);
    expect(off.takesOverPasswords()).toBe(false);
  });
});

describe('choosing a store driver, files store and queue backend', () => {
  const settings = testSettings();
  const has = (name: string) => personalCapabilities().has(name);

  it('opens the hub\'s own store for sqlite, and refuses an unknown driver or one whose capability is off', () => {
    const modules: HubModules = { ...fakeModules(), store: () => Promise.reject(new Error('the hub module')) };
    expect(storeFactory(settings, modules, [], has)).toBe(modules.store);
    const named = (name: string) => ({ ...settings, extensionsEnv: { ...settings.extensionsEnv, FNLOOM_STORE: name } });
    expect(() => storeFactory(named('nope'), modules, [], has)).toThrow(/no store driver by that name \(sqlite\)/);
    expect(() => storeFactory(named('pg'), modules, [{ ...sqliteDriver, name: 'pg', capability: 'store.postgres' }], has)).toThrow(/store.postgres, which is off/);
  });

  it('refuses a files store or queue backend that isn\'t there or isn\'t on', async () => {
    const options = { at: 'cloud', dir: '.', database: ':memory:', busyTimeout: 100, clock: () => 0 };
    expect(() => openContentFiles(options)).toThrow(/no files store by that name/);
    expect(() => openContentFiles(options, [{ ...fsFilesBackend, name: 'cloud', capability: 'files.s3' }], has)).toThrow(/files.s3, which is off/);
    const store = await testStore();
    const context = { store, log: memoryLog().log, settings: { ...settings, extensionsEnv: { ...settings.extensionsEnv, FNLOOM_QUEUE: 'shared' } } };
    const guard = new VaultGuard({ minLength: 8 });
    await expect(openJobQueue(context, [], has, guard)).rejects.toThrow(/no job queue backend by that name/);
    await expect(openJobQueue(context, [{ ...storeQueueBackend, name: 'shared', capability: 'queue.shared' }], has, guard)).rejects.toThrow(/queue.shared, which is off/);
    const on = new CapabilitySet(['queue.shared']);
    const opened = await openJobQueue(context, [{ ...storeQueueBackend, name: 'shared', capability: 'queue.shared' }], (name) => on.has(name), guard);
    // another backend's queues get the vault's guard in front of them
    expect(opened.ports.work.queue).not.toBe(store.ports.work.queue);
    await store.close();
  });
});


describe('web bundles', () => {
  it('take a path inside the declared folder only: no dotfile, no way out', () => {
    expect(bundlePath('bundle.js')).toEqual(['bundle.js']);
    expect(bundlePath('assets/app.js')).toEqual(['assets', 'app.js']);
    for (const path of ['', '.env', 'assets/.hidden', '../package.json', 'a/../../b', '/etc/passwd', 'a//b', 'a\\..\\b']) expect(bundlePath(path)).toBeUndefined();
    expect(bundleUrl({ name: 'example', web: { dir: '/x', entry: 'dist/my bundle.js' } })).toBe('/extensions/example/dist/my%20bundle.js');
    expect(bundleUrl({ name: 'example' })).toBeUndefined();
  });
});

describe('replacing modules', () => {
  it('puts an extension\'s factory in place of the hub\'s; the last of two replacing one wins, with a warning', () => {
    const { log, records } = memoryLog();
    const base = fakeModules();
    const services = (): MetricsServices => ({
      calls: { begin: () => Promise.reject(new Error('unused')), get: () => Promise.resolve(undefined), list: () => Promise.resolve({ items: [] }) },
      fns: { settled: () => Promise.resolve(), metrics: () => Promise.resolve([]), days: () => Promise.resolve([]) },
    });
    const first: HubModules['metrics'] = () => ({ services: services() });
    const second: HubModules['metrics'] = () => ({ services: services() });
    const loaded = (name: string, metrics: HubModules['metrics']): LoadedExtension => ({ extension: { name, version: '1', replaceModules: { metrics } }, settings: {}, granted: [] });
    const replaced = replacedModules(base, [loaded('a', first), loaded('b', second)], log);
    expect(replaced.metrics).toBe(second);
    expect(replaced.chat).toBe(base.chat);
    expect(records.map((one) => one.msg)).toContain('extension.module.replaced-twice');
  });
});

describe('the database files store', () => {
  it('keeps content in the hub\'s database only on SQLite', () => {
    const options = { at: 'database', dir: '.', database: ':memory:', busyTimeout: 100, clock: () => 0, store: 'postgres' };
    expect(() => openContentFiles(options)).toThrow(/FNLOOM_STORE=postgres/);
    const files = openContentFiles({ ...options, store: 'sqlite' });
    files.close();
  });
});
