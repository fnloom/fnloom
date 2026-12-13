/**
 * A hub started with extensions that carry licenses (other modules fakes): Settings › License is told which extensions
 * run and whether one's own setting holds a license; the `license.check` job checks the licenses again with the ones
 * the settings hold and, when what the hub may do changed, tells browsers. The chat fns about updates
 * (`hub/update_status`, `hub/update_notes`) are registered on execution's hub fns. A start that fails before the
 * lifecycle owns the store closes it, and an unknown `FNLOOM_TIME_ZONE` falls back with a warning.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityName, IDS, mintId, personalCapabilities, QualifiedName, type Capabilities, type CapabilitiesView, type CapabilityNotice, type OutcomeWire } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeModules, fakeServices, recordingPush, testSettings } from '../api/testing/rig.ts';
import { HubFns } from '../execution/executors.ts';
import type { ExecutionJob } from '../execution/ports.ts';
import { machineZone, setHubPlace } from '../execution/time.ts';
import type * as JobsModule from '../jobs/index.ts';
import type { ScheduledJob } from '../jobs/index.ts';
import type { HubLicense, LicenseHost } from '../extensions/hub-license.ts';
import type { HubExtensions } from '../extensions/index.ts';
import { openSqliteStore } from '../store/sqlite.ts';
import { memoryLog } from '../testing.ts';
import type { HubSettings } from './env.ts';
import type { HubModules, RunningHub } from './index.ts';
import { HUB_INFO } from './info.ts';
import { startHub } from './start.ts';

/** The jobs the hub added, by name. */
const jobs = vi.hoisted(() => new Map<string, ScheduledJob>());
vi.mock('../jobs/index.ts', async (importOriginal) => {
  const real = await importOriginal<typeof JobsModule>();
  class KeptJobs extends real.JobScheduler {
    override add(job: ScheduledJob): void { jobs.set(job.name, job); super.add(job); }
  }
  return { ...real, JobScheduler: KeptJobs };
});

/** Capabilities a test turns on as a license check would. */
class Switchable implements Capabilities {
  // the public build's to start with (the sqlite store needs one)
  readonly names = new Set<CapabilityName>(personalCapabilities().list());
  readonly seats = 1;
  has(name: CapabilityName): boolean { return this.names.has(name); }
  list(): readonly CapabilityName[] { return [...this.names].sort(); }
  notices(): readonly CapabilityNotice[] { return []; }
  view(): CapabilitiesView { return { capabilities: [...this.list()], seats: this.seats, notices: [] }; }
}

const dir = mkdtempSync(join(tmpdir(), 'fnloom-start-license-'));
const logged = memoryLog();
const capabilities = new Switchable();
/** What the license place was asked. */
const checks: Array<{ force: boolean; tokens: readonly string[] }> = [];
let host: LicenseHost | undefined;
/** What the next refresh turns on. */
let turnOn: CapabilityName | undefined;
let refreshes = 0;
const hubFns = new HubFns();
let hub: RunningHub;

function settingsFor(data: string): HubSettings {
  const base = testSettings();
  return {
    ...base,
    hubEnv: { ...base.hubEnv, FNLOOM_DATA: data, FNLOOM_KEYS_FILE: join(data, 'keys.json'), FNLOOM_FILES_DIR: join(data, 'files'), FNLOOM_LOG_DIR: join(data, 'logs') },
    logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    authEnv: { ...base.authEnv, FNLOOM_ADMIN_EMAIL: undefined, FNLOOM_ADMIN_PASSWORD: undefined },
  };
}

/** The fake modules, with execution's hub fns where the hub registers the update fns. */
function modules(): HubModules {
  const fakes = { link: { connections: { stopAll: () => Promise.resolve() }, supervisor: { startAll: () => Promise.resolve(), stopAll: () => Promise.resolve() } } };
  const execution = Object.assign({}, fakeServices(fakes).execution, { hubFns });
  return { ...fakeModules(fakes), execution: () => ({ services: execution }) };
}

/** The license place as the hub uses it at start: attached to, and asked to check again. */
const license = {
  attach: (given: LicenseHost) => { host = given; },
  checkRevocations: (force: boolean, tokens: readonly string[]) => { checks.push({ force, tokens }); return Promise.resolve(); },
};

/** The license an extension's settings slice holds. */
const licenseOf = (slice: object | undefined): string | undefined => {
  const value: unknown = slice === undefined ? undefined : Reflect.get(slice, 'license');
  return typeof value === 'string' ? value : undefined;
};

const extensions: HubExtensions = {
  loaded: [
    { extension: { name: 'acme', version: '1.2.3', license: { publicKey: 'k', token: (settings) => licenseOf(settings['acme']) } }, settings: { acme: { license: 'fl1.acme' } }, granted: [] },
    // an extension whose setting holds only spaces has no license of its own
    { extension: { name: 'blank', version: '0.1.0', license: { publicKey: 'k', token: () => '  ' } }, settings: {}, granted: [] },
  ],
  capabilities,
  refresh: () => {
    refreshes += 1;
    if (turnOn !== undefined) capabilities.names.add(turnOn);
    return Promise.resolve();
  },
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the hub calls only these of the license place at start and in its check
  license: license as unknown as HubLicense,
};

beforeAll(async () => {
  hub = await startHub({
    settings: settingsFor(dir), port: 0, log: logged.log, pushSender: recordingPush(), extensions, modules: modules(),
    keyMaker: { secret: () => 'l'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
  });
});

afterAll(async () => {
  await hub.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('a hub whose extensions carry licenses', () => {
  it('tells Settings › License which extensions run, that a setting holds a license, and whether it can restart', () => {
    expect(host?.running()).toEqual([{ name: 'acme', version: '1.2.3' }, { name: 'blank', version: '0.1.0' }]);
    expect(host?.fromSettings()).toBe(true);
    expect(host?.canRestart()).toBe(false);
  });

  it('checks the licenses again with the ones the settings hold, and says nothing when nothing changed', async () => {
    const check = jobs.get('license.check');
    if (check === undefined) throw new Error('no license.check job');
    const changed: unknown[] = [];
    const stop = hub.services.bus.subscribe('capabilities.changed', (event) => { changed.push(event); });
    const before = refreshes;
    await check.run(new AbortController().signal, { key: 'k', attempt: 1 });
    expect(checks.at(-1)).toEqual({ force: false, tokens: ['fl1.acme'] });
    expect(refreshes).toBe(before + 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(changed).toEqual([]);
    // a check that turns a capability on tells the browsers
    turnOn = CapabilityName.parse('updates.policy');
    await check.run(new AbortController().signal, { key: 'k2', attempt: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(changed).toEqual([{}]);
    stop();
  });
});

describe('the update fns on execution\'s hub fns', () => {
  /** Run a hub fn as a person of this role. */
  const run = (fn: string, args: Record<string, unknown>, role: string): Promise<OutcomeWire> => {
    const id = mintId('run');
    const user = { id: mintId('actor'), name: 'Ada', email: 'ada@example.com', role, groups: [], timeZone: 'UTC', locale: 'en' };
    return hubFns.execute(
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the update fns read only the run and its request
      { run: { id, fn: QualifiedName.parse(fn) }, request: { args, run: { id, user, caller: user.id, turn: IDS.turn.parse('trn_1'), time: { now: 5 } } } } as unknown as ExecutionJob,
      new AbortController().signal,
    );
  };

  it('answers the hub\'s update status and its release notes', async () => {
    expect(await run('hub/update_status', {}, 'admin')).toMatchObject({ status: 'done', result: { version: HUB_INFO.version } });
    expect(await run('hub/update_status', {}, 'member')).toMatchObject({ status: 'done', result: { version: HUB_INFO.version } });
    expect(await run('hub/update_notes', {}, 'member')).toMatchObject({ status: 'done', result: { notes: [] } });
  });
});

describe('a start that fails', () => {
  it('closes the store it opened, and warns of a time zone it doesn\'t know', async () => {
    const failing = memoryLog();
    const closed: string[] = [];
    const base = settingsFor(join(dir, 'failing'));
    try {
      await expect(startHub({
        settings: { ...base, hubEnv: { ...base.hubEnv, FNLOOM_TIME_ZONE: 'Nowhere/Atlantis' } }, port: 0, log: failing.log, pushSender: recordingPush(),
        keyMaker: { secret: () => 'f'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
        modules: {
          ...fakeModules(),
          store: async (options) => {
            const store = await openSqliteStore({ ...options, file: ':memory:' });
            const close = store.close.bind(store);
            return Object.assign(store, {
              migrate: () => Promise.reject(new Error('the disk is gone')),
              close: async () => { closed.push('closed'); await close(); throw new Error('closing failed too'); },
            });
          },
        },
      })).rejects.toThrow('the disk is gone');
    } finally {
      setHubPlace({ timeZone: machineZone() });
    }
    expect(closed).toEqual(['closed']);
    expect(failing.records.find((record) => record.msg === 'hub.time-zone.unknown')?.level).toBe('warn');
  });
});
