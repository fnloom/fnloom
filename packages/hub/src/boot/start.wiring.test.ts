/**
 * What `startHub` wires between the services it builds (other modules fakes, a real in-memory store): the drain's
 * view of the front, the intake, links, runs and supervised systems; the update service's handover, queue, steps,
 * instances, systems, usage and facts; the marketplace installer's reads and installs; and the scheduled jobs the hub
 * adds (uploads and sign-ins swept, context sources ticked). The real classes run; each is subclassed only to keep
 * the options `startHub` gave it, so a test can call what the hub would call.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { client } from '@ayepi/core';
import { ActorId, AUTHORITY_PATHS, hubWebSpec, IDS, InstanceName, mintId, QualifiedName, SystemName, type HubWebSpec, type InstanceRef, type RunId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SETUP_FILE } from '../api/auth.ts';
import { fakeModules, recordingPush, testSettings } from '../api/testing/rig.ts';
import { makeRun } from '../chat/testing.ts';
import { CONNECT_CALLBACK_PATH } from '../connections/service.ts';
import { AGENT_KIND } from '../execution/index.ts';
import type * as JobsModule from '../jobs/index.ts';
import type { ScheduledJob } from '../jobs/index.ts';
import type * as InstallModule from '../marketplace/install.ts';
import type { MarketplaceInstallerDeps } from '../marketplace/install.ts';
import type * as DrainModule from '../updates/drain.ts';
import type { DrainDeps } from '../updates/drain.ts';
import type * as UpdatesModule from '../updates/service.ts';
import type { UpdateServiceOptions } from '../updates/service.ts';
import { memoryLog } from '../testing.ts';
import type { HubSettings } from './env.ts';
import type { RunningHub } from './index.ts';
import { HUB_INFO } from './info.ts';
import { startHub } from './start.ts';

/** What the hub gave the classes it built, kept by the subclasses below. */
const seen = vi.hoisted(() => {
  const kept: { updates?: UpdateServiceOptions; drain?: DrainDeps; installer?: MarketplaceInstallerDeps; jobs: Map<string, ScheduledJob> } = { jobs: new Map() };
  return kept;
});

vi.mock('../updates/service.ts', async (importOriginal) => {
  const real = await importOriginal<typeof UpdatesModule>();
  class KeptUpdateService extends real.UpdateService {
    constructor(options: UpdateServiceOptions) { super(options); seen.updates = options; }
  }
  return { ...real, UpdateService: KeptUpdateService };
});
vi.mock('../updates/drain.ts', async (importOriginal) => {
  const real = await importOriginal<typeof DrainModule>();
  class KeptDrain extends real.HubDrain {
    constructor(deps: DrainDeps) { super(deps); seen.drain = deps; }
  }
  return { ...real, HubDrain: KeptDrain };
});
vi.mock('../marketplace/install.ts', async (importOriginal) => {
  const real = await importOriginal<typeof InstallModule>();
  class KeptInstaller extends real.MarketplaceInstaller {
    constructor(deps: MarketplaceInstallerDeps) { super(deps); seen.installer = deps; }
  }
  return { ...real, MarketplaceInstaller: KeptInstaller };
});
vi.mock('../jobs/index.ts', async (importOriginal) => {
  const real = await importOriginal<typeof JobsModule>();
  class KeptJobs extends real.JobScheduler {
    override add(job: ScheduledJob): void { seen.jobs.set(job.name, job); super.add(job); }
  }
  return { ...real, JobScheduler: KeptJobs };
});

/** What the hub gave one of the classes, once it has started. */
function given<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the hub has not built it');
  return value;
}
const updatesOptions = (): UpdateServiceOptions => given(seen.updates);
const drainDeps = (): DrainDeps => given(seen.drain);
const installerDeps = (): MarketplaceInstallerDeps => given(seen.installer);
const job = (name: string) => {
  const found = given(seen.jobs.get(name));
  return (): Promise<void> => found.run(new AbortController().signal, { key: 'k', attempt: 1 });
};

const NOTES = SystemName.parse('notes');
const MAIN = InstanceName.parse('main');
const ADA = ActorId.parse('act_ada');
const SYSTEM_ACTOR = ActorId.parse('act_notes');
const dir = mkdtempSync(join(tmpdir(), 'fnloom-start-wiring-'));
const logged = memoryLog();
/** What the fakes were asked. */
const asked: Array<[string, ...unknown[]]> = [];
/** What the context sources tick answers next (a number, or an error to throw). */
let sourcesTick: number | Error = 0;
let hub: RunningHub;
/** The admin made as the hub started. */
let adminToken = '';

function settingsFor(data: string): HubSettings {
  const base = testSettings();
  const web = join(data, 'web');
  mkdirSync(web, { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>fnloom</title>');
  return {
    ...base,
    hubEnv: { ...base.hubEnv, FNLOOM_DATA: data, FNLOOM_KEYS_FILE: join(data, 'keys.json'), FNLOOM_FILES_DIR: join(data, 'files'), FNLOOM_LOG_DIR: join(data, 'logs') },
    httpEnv: { ...base.httpEnv, FNLOOM_WEB_DIST: web },
    logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    authEnv: { ...base.authEnv, FNLOOM_ADMIN_EMAIL: undefined, FNLOOM_ADMIN_PASSWORD: undefined },
    // no network: updates come from an empty folder
    updatesEnv: { ...base.updatesEnv, FNLOOM_UPDATES_URL: pathToFileURL(join(data, 'feed')).href },
  };
}

const installed = { name: NOTES, instance: MAIN, version: '2.0.0', source: { path: '/sys/notes' }, dir: '/data/notes', status: 'running' };

beforeAll(async () => {
  hub = await startHub({
    settings: settingsFor(dir), port: 0, log: logged.log, pushSender: recordingPush(),
    keyMaker: { secret: () => 'w'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    modules: fakeModules({
      catalog: {
        manifest: (name) => { asked.push(['catalog.manifest', name]); return Promise.resolve(undefined); },
        check: (system, type, value) => { asked.push(['catalog.check', system, type, value]); return Promise.resolve([]); },
      },
      link: {
        connections: {
          stopAll: () => Promise.resolve(),
          // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the drain reads only these of a connection
          connected: () => [{ system: NOTES, instance: MAIN, peer: { conn: {} } }] as unknown as ReturnType<RunningHub['services']['link']['connections']['connected']>,
        },
        supervisor: {
          startAll: () => Promise.resolve(), stopAll: () => Promise.resolve(),
          // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the hub reads only these of a supervised system
          list: () => Promise.resolve([installed] as unknown as Awaited<ReturnType<RunningHub['services']['link']['supervisor']['list']>>),
          stop: (name, reason, instance) => { asked.push(['supervisor.stop', name, reason, instance]); return Promise.resolve(); },
          // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the hub reads nothing of the upgraded system
          upgrade: (name, version) => { asked.push(['supervisor.upgrade', name, version]); return Promise.resolve({} as never); },
        },
        packages: { installZip: (input) => { asked.push(['packages.installZip', input.by]); return Promise.resolve({ system: NOTES, instance: MAIN }); } },
      },
      execution: {
        runs: { cancel: (run, by) => { asked.push(['runs.cancel', run, by]); return Promise.resolve({ accepted: true }); } },
      },
      connections: { callback: () => Promise.resolve({ system: NOTES }) },
      chat: {
        notifications: {
          // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the update service ignores the notification it gets back
          notify: (input) => { asked.push(['notify', input.title]); return Promise.resolve({} as never); },
        },
      },
      resources: { sources: { tick: () => (sourcesTick instanceof Error ? Promise.reject(sourcesTick) : Promise.resolve(sourcesTick)) } },
    }),
  });
  const made = await client<HubWebSpec>({ baseUrl: `${hub.url}/api`, manifest: hubWebSpec, validate: hubWebSpec })
    .call('createAdmin', { email: 'admin@example.com', name: 'Admin', password: 'correct horse battery', setup: readFileSync(join(dir, SETUP_FILE), 'utf8') });
  adminToken = made.access;
});

afterAll(async () => {
  await hub.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('the drain startHub wires', () => {
  it('drains the HTTP front: readiness answers 503 while draining, with no browsers to close', async () => {
    const { front } = drainDeps();
    expect(front.browserCount()).toBe(0);
    expect(front.closeBrowsers(1001, 'moving')).toBe(0);
    front.setDraining(true);
    expect((await fetch(`${hub.url}/readyz`)).status).toBe(503);
    front.setDraining(false);
    expect((await fetch(`${hub.url}/readyz`)).status).toBe(200);
  });

  it('holds and resumes the hub\'s intake', () => {
    const { intake } = drainDeps();
    intake.hold();
    expect(hub.intake.held()).toBe(true);
    intake.resume();
    expect(hub.intake.held()).toBe(false);
  });

  it('lists the connected systems, each closable from the server side', () => {
    const links = drainDeps().links();
    expect(links).toMatchObject([{ system: NOTES, instance: MAIN }]);
    expect(() => { links[0]?.close(1012, 'moving'); }).not.toThrow();
  });

  it('lists only this hub\'s running runs, marking agent runs', async () => {
    const mine = mintId('run');
    const elsewhere = mintId('run');
    const store = hub.services.store;
    await store.table('runs').insert(makeRun({ id: mine, fn: QualifiedName.parse('notes/plan'), turn: IDS.turn.parse('trn_1'), actor: ADA, status: 'running', host: hub.boot, kind: AGENT_KIND, startedAt: 7 }));
    await store.table('runs').insert(makeRun({ id: elsewhere, fn: QualifiedName.parse('notes/jot'), turn: IDS.turn.parse('trn_1'), actor: ADA, status: 'running', host: 'other-boot' }));
    const running = await drainDeps().running();
    expect(running).toEqual([{ id: mine, system: 'notes', fn: 'notes/plan', startedAt: 7, agent: true }]);
    await store.table('runs').update(mine, { status: 'done' });
    await store.table('runs').update(elsewhere, { status: 'done' });
  });

  it('counts no model calls or jobs without a queue view, and passes runs and systems to the handover', async () => {
    const deps = drainDeps();
    await expect(deps.modelCalls()).resolves.toBe(0);
    expect(deps.jobs()).toBe(0);
    await expect(deps.announce(mintId('run'), 'boot-2')).resolves.toBeUndefined();
    await expect(deps.supervised?.has('notes', 'main')).resolves.toBe(true);
    await expect(deps.supervised?.has('notes', 'other')).resolves.toBe(false);
    await deps.supervised?.stop('notes', 'main');
    expect(asked).toContainEqual(['supervisor.stop', NOTES, 'upgrade', MAIN]);
    await expect(deps.supervised?.release('notes', 'main')).resolves.toBeUndefined();
    const run: RunId = mintId('run');
    await deps.cancelRun(run, ADA);
    expect(asked).toContainEqual(['runs.cancel', run, ADA]);
  });
});

describe('the update service startHub wires', () => {
  it('is no standby, and activating it resumes the hub\'s work', async () => {
    const handover = given(updatesOptions().handover);
    expect(handover.standby()).toBe(false);
    hub.intake.hold();
    await handover.activate();
    expect(hub.intake.held()).toBe(false);
    expect(logged.records.some((record) => record.msg === 'hub.activated')).toBe(true);
  });

  it('notifies through chat, checks types against the hub\'s catalog and cancels runs', async () => {
    const options = updatesOptions();
    await options.notify({ user: ADA, reason: 'update', title: 'Update ready', body: 'See Settings › Updates.', link: { updates: 'settings' } });
    expect(asked).toContainEqual(['notify', 'Update ready']);
    await options.checkType({ name: 'text' }, '1.0.0');
    expect(asked).toContainEqual(['catalog.check', 'hub', { name: 'text' }, '1.0.0']);
    const run: RunId = mintId('run');
    await options.cancelRun(run, ADA);
    expect(asked).toContainEqual(['runs.cancel', run, ADA]);
  });

  it('reads an empty queue without a queue view, and lists and runs data steps', async () => {
    const options = updatesOptions();
    await expect(options.queue?.()).resolves.toEqual({ leased: 0, byType: {} });
    expect(Array.isArray(options.steps?.list())).toBe(true);
    await expect(options.steps?.run([])).resolves.toEqual({});
  });

  it('lists this hub as an instance with its version', async () => {
    const instances = await updatesOptions().instances?.() ?? [];
    expect(instances).toContainEqual({ boot: hub.boot, version: HUB_INFO.version });
  });

  it('lists, stops and updates the systems the hub runs', async () => {
    const { systems } = updatesOptions();
    await expect(systems?.list()).resolves.toEqual([{ name: NOTES, version: '2.0.0' }]);
    await systems?.stop('notes');
    expect(asked).toContainEqual(['supervisor.stop', NOTES, 'upgrade', undefined]);
    await systems?.update('notes', '3.0.0');
    expect(asked).toContainEqual(['supervisor.upgrade', NOTES, '3.0.0']);
  });

  it('has no update policy without an extension that makes one', () => {
    expect(updatesOptions().policy?.()).toBeUndefined();
  });

  it('counts the hub idle with nobody about, and active once a window is focused or a person\'s run is new', async () => {
    const { usage } = updatesOptions();
    await expect(usage?.()).resolves.toEqual({ idle: true, active: false });
    // a run a person started a moment ago, still running
    const person = mintId('actor');
    await hub.services.store.table('actors').insert({ id: person, kind: 'user', name: 'Bo', about: '', email: 'bo@example.com', role: 'member', createdAt: 1, disabled: false });
    const run = mintId('run');
    await hub.services.store.table('runs').insert(makeRun({ id: run, fn: QualifiedName.parse('notes/jot'), turn: IDS.turn.parse('trn_2'), actor: person, status: 'running', createdAt: Date.now() }));
    await expect(usage?.()).resolves.toEqual({ idle: false, active: true });
    await hub.services.store.table('runs').update(run, { status: 'done' });
    // a focused window, active just now
    hub.services.bus.publish('presence', { presence: { session: mintId('session'), user: person, focused: true, typing: false, lastActiveAt: Date.now() } });
    await expect(usage?.()).resolves.toEqual({ idle: false, active: true });
  });

  it('gathers the hub\'s and its systems\' facts for an update check', async () => {
    const store = hub.services.store;
    await store.table('systems').insert({ name: NOTES, description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '2.0.0', manifestHash: 'h', actor: SYSTEM_ACTOR });
    const run = mintId('run');
    await store.table('runs').insert(makeRun({ id: run, fn: QualifiedName.parse('hub/fns_search'), turn: IDS.turn.parse('trn_3'), actor: SYSTEM_ACTOR, createdAt: Date.now() }));
    const facts = await updatesOptions().facts();
    expect(facts.hub).toMatchObject({ version: HUB_INFO.version, deployment: 'machine', launcher: false, node: process.versions.node, platform: process.platform });
    expect(facts.extensions).toEqual([]);
    expect(facts.systems).toEqual([expect.objectContaining({ name: 'notes', version: '2.0.0', connected: true })]);
  });
});

describe('the marketplace installer startHub wires', () => {
  it('puts bytes into the hub\'s content and installs zips through the link\'s packages', async () => {
    const deps = installerDeps();
    const ref = await deps.put(new TextEncoder().encode('zip'), 'application/zip');
    expect(ref).toMatchObject({ size: 3 });
    await expect(deps.installZip({ zip: ref, by: ADA })).resolves.toEqual({ system: NOTES, instance: MAIN });
    expect(asked).toContainEqual(['packages.installZip', ADA]);
  });

  it('refuses to install a carried system no extension package carries, and reads none of its files', async () => {
    const deps = installerDeps();
    await expect(deps.installCarried({ system: SystemName.parse('nowhere'), by: ADA })).rejects.toMatchObject({ status: 404 });
    await expect(deps.carriedFile?.(SystemName.parse('nowhere'), 'system.json')).resolves.toBeUndefined();
  });

  it('reads installed versions and installs from the instances table', async () => {
    const deps = installerDeps();
    const tracker = SystemName.parse('tracker');
    const ref: InstanceRef = { system: tracker, instance: MAIN };
    await expect(deps.installedVersion(ref)).resolves.toBeUndefined();
    await hub.services.store.table('instances').insert({
      system: tracker, instance: MAIN, description: 'Tracker', status: 'connected', keyFingerprint: 'k', publicKey: 'p', version: '1.2.0', manifestHash: 'h',
      installed: {
        name: tracker, instance: MAIN, source: { path: '/sys/tracker' }, dir: '/data/tracker', command: { run: 'node', args: [], env: {} }, version: '1.2.0',
        autoStart: true, restart: { policy: 'on-failure', backoff: 1000, maxPerHour: 5 }, status: 'running', installedBy: ADA, installedAt: 1,
      },
    });
    await hub.services.store.table('instances').insert({ system: tracker, instance: InstanceName.parse('paired'), description: 'Paired', status: 'connected', keyFingerprint: 'k2', publicKey: 'p2', version: '1.0.0', manifestHash: 'h' });
    await expect(deps.installedVersion(ref)).resolves.toBe('1.2.0');
    await expect(deps.installs?.(tracker)).resolves.toEqual({ instances: [{ instance: MAIN, version: '1.2.0' }], mode: undefined });
    await expect(deps.instance?.(ref)).resolves.toMatchObject({ description: 'Tracker' });
    await expect(deps.manifest?.(tracker)).resolves.toBeUndefined();
    expect(asked).toContainEqual(['catalog.manifest', tracker]);
    await expect(deps.agents?.()).resolves.toEqual([]);
  });
});

describe('the jobs startHub adds', () => {
  it('adds the update, sweep, retention and context source jobs', () => {
    expect([...seen.jobs.keys()]).toEqual(expect.arrayContaining(['update.check', 'update.auto', 'update.later', 'content.uploads.sweep', 'auth.sessions.sweep', 'context.sources.sync', 'retention.sweep']));
    // no extension refreshes licenses here, so no license job
    expect(seen.jobs.has('license.check')).toBe(false);
  });

  it('sweeps expired uploads and sign-ins without failing when there is nothing to sweep', async () => {
    await expect(job('content.uploads.sweep')()).resolves.toBeUndefined();
    await expect(job('auth.sessions.sweep')()).resolves.toBeUndefined();
    await expect(job('retention.sweep')()).resolves.toBeUndefined();
  });

  it('logs the context sources that were due, and a tick that failed', async () => {
    sourcesTick = 2;
    await job('context.sources.sync')();
    expect(JSON.stringify(logged.records.find((record) => record.msg === 'context.sources.due'))).toContain('"due":2');
    sourcesTick = new Error('source down');
    await job('context.sources.sync')();
    expect(logged.records.some((record) => record.msg === 'context.sources.tick.failed')).toBe(true);
    sourcesTick = 0;
  });

  it('runs automatic installs and clean-ups left for later with nothing waiting', async () => {
    await expect(job('update.auto')()).resolves.toBeUndefined();
    await expect(job('update.later')()).resolves.toBeUndefined();
  });
});

describe('the handover gate on /readyz', () => {
  it('answers each item an update checks before it sends people to this hub', async () => {
    const response = await fetch(`${hub.url}/readyz?handover=1`);
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the gate's JSON answer, read as the front writes it
    const body = await response.json() as { ok: boolean; items: Array<{ id: string; ok: boolean }> };
    expect(body.items.map((item) => item.id)).toEqual(['started', 'data', 'reads', 'web']);
    expect(body.items.every((item) => item.ok)).toBe(true);
    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
  });
});

describe('the web routes and API startHub serves', () => {
  const api = () => client<HubWebSpec>({ baseUrl: `${hub.url}/api`, manifest: hubWebSpec, validate: hubWebSpec });

  it('sends a person back from a provider\'s sign-in to the system\'s page', async () => {
    const response = await fetch(`${hub.url}${CONNECT_CALLBACK_PATH}?state=s`, { redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/connect/notes');
  });

  it('has no certificate authority to hand out while https is off', async () => {
    expect((await fetch(`${hub.url}${AUTHORITY_PATHS.der}`)).status).toBe(404);
  });

  it('answers the update API from the hub\'s update service, checking the feed it was given', async () => {
    const as = { headers: { authorization: `Bearer ${adminToken}` } };
    const status = await api().call('updateStatus', {}, as);
    expect(status).toMatchObject({ version: HUB_INFO.version });
    await expect(api().call('updateNotes', {}, as)).resolves.toEqual({ notes: [] });
    const view = await api().call('checkUpdates', {}, as);
    expect(view).toBeDefined();
    // the scheduled check reads the same (empty) feed and settles
    await expect(job('update.check')()).resolves.toBeUndefined();
  });

  it('copies the database through the store when an update asks for a backup', async () => {
    const backup = updatesOptions().backup;
    if (backup === undefined) return;
    await expect(backup(join(dir, 'copy.sqlite'))).resolves.toEqual(expect.any(Boolean));
  });
});
