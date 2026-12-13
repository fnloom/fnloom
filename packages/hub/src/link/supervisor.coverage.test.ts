/**
 * The process supervisor's refusals and edges: an upgrade of a system that isn't installed, a new version that is
 * another system's (its fetched files discarded), a stop of a system it doesn't run, and the granted network without
 * a list of connection servers (the marker lets nothing more through).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONNECTION_SERVERS, SystemName, type InstallSource, type SystemGrants, type SystemPackageManifest } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN } from '../catalog/fixtures.ts';
import { NodeInstaller, type Installer, type SystemPackage } from './process.ts';
import { FakeLauncher, FakeNetwork, RIG_SETTINGS, linkRig, systemJson, type LinkRig } from './rig.ts';
import { ProcessSupervisor, grantedNetwork } from './supervisor.ts';

/** Writes a system.json for the source's version instead of running npm or git. */
class FakeInstaller implements Installer {
  name: string;
  instances: SystemPackageManifest['instances'] = 'one';

  constructor(name: string) {
    this.name = name;
  }
  async fetch(source: InstallSource, dir: string): Promise<SystemPackage> {
    if ('path' in source) { return this.describe(source.path); }
    const version = 'package' in source ? (source.version === 'latest' ? '9.0.0' : source.version) : 'git' in source ? source.ref : '1.0.0';
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'system.json'), JSON.stringify(systemJson(this.name, version, { instances: this.instances })));
    return this.describe(dir);
  }
  describe(dir: string): Promise<SystemPackage> {
    return new NodeInstaller({ npm: RIG_SETTINGS.packaging.FNLOOM_NPM, maxBytes: RIG_SETTINGS.packaging.FNLOOM_PACKAGE_MAX }).describe(dir);
  }
}

let rig: LinkRig;
let dir: string;
let launcher: FakeLauncher;
const SHOP = SystemName.parse('shop');

function supervisor(name = 'shop', perHour = 2, installer = new FakeInstaller(name), systemsDir = dir, stopTimeout = 50, storeDrivers?: string) {
  return new ProcessSupervisor({
    store: rig.store, log: rig.log, clock: () => rig.time.now, links: rig.links, pairing: rig.pairing, config: rig.config, instances: rig.instances,
    launcher, installer, network: new FakeNetwork(),
    settings: { systemsDir, hubLink: 'ws://hub:4300/link', stopTimeout, backoff: 5, perHour, maxBackoff: 300_000, ...(storeDrivers === undefined ? {} : { storeDrivers }) },
  });
}

beforeEach(async () => {
  rig = await linkRig();
  dir = mkdtempSync(join(tmpdir(), 'harness-sup-'));
  launcher = new FakeLauncher();
});
afterEach(async () => {
  await rig.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('the supervisor\'s refusals', () => {
  it('refuses to upgrade a system that isn\'t installed', async () => {
    const sup = supervisor();
    await expect(sup.upgrade(SHOP, '2.0.0')).rejects.toMatchObject({ status: 404, code: 'NOT_INSTALLED' });
    await expect(sup.upgradeTo(SHOP, { package: '@x/shop', version: '2.0.0' })).rejects.toMatchObject({ status: 404, code: 'NOT_INSTALLED' });
  });

  it('refuses a new version that is another system, and discards what it fetched', async () => {
    const installer = new FakeInstaller('shop');
    const sup = supervisor('shop', 2, installer);
    await sup.install({ source: { package: '@x/shop', version: '1.0.0' }, autoStart: false, by: ADMIN });
    const before = await readdir(join(dir, 'shop', 'versions'));
    installer.name = 'other';
    await expect(sup.upgradeTo(SHOP, { package: '@x/other', version: '2.0.0' })).rejects.toMatchObject({ status: 422, code: 'WRONG_SYSTEM', message: 'the new version is other, not shop' });
    expect(await readdir(join(dir, 'shop', 'versions'))).toEqual(before);
    expect((await sup.list())[0]).toMatchObject({ version: '1.0.0' });
  });

  it('stops nothing for a system it doesn\'t run', async () => {
    const sup = supervisor();
    await expect(sup.stop(SystemName.parse('ghost'), 'shutdown')).resolves.toBeUndefined();
    expect(launcher.launched).toEqual([]);
  });
});

describe('the granted network', () => {
  it('lets through no connection servers when it has no list of them', async () => {
    const refused = rig.grants.refused.bind(rig.grants);
    const grants = { grants: (): Promise<SystemGrants> => Promise.resolve({ hub: [], network: ['api.github.com', CONNECTION_SERVERS] }), refused };
    const subscribed: string[] = [];
    const network = grantedNetwork(grants, { subscribe: (event) => { subscribed.push(event); return () => undefined; } });
    expect(await network.hosts(SHOP)).toEqual(['api.github.com']);
    network.onChange(() => undefined);
    expect(subscribed).toEqual(['capabilities.changed', 'catalog.changed']);
  });
});
