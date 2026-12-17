/**
 * An instance an admin turned off for the whole hub (`InstanceRecord.off`): it reads as disconnected, is asked to
 * stop, its link is refused until it is turned on, no call is routed to it, and it is never a system's default.
 */
import { InstanceName, ResourceUri, SystemName, type Manifest, type ResourceRoot } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN, manifestFor, vectors } from '../catalog/fixtures.ts';
import { settle } from '../testing.ts';
import { FakeSystem, linkRig, pairDirectly, type LinkRig } from './rig.ts';
import { adminOff } from './router.ts';
import { defaultInstanceOf, InstanceKeeper, liveStatus } from './status.ts';

const FS = SystemName.parse('vectors');
const LAPTOP = InstanceName.parse('laptop');
const DESK = InstanceName.parse('desk');

let rig: LinkRig;
let manifest: Manifest;
beforeEach(async () => {
  rig = await linkRig();
  manifest = { ...(await manifestFor(vectors)), resources: true };
});
afterEach(() => rig.stop());

function root(name: InstanceName): ResourceRoot {
  return { uri: ResourceUri.parse(`file://${name}/work`), name: `${name} work`, description: 'w', index: 'none', ignore: [], watch: false };
}

async function instance(name: InstanceName, keys?: FakeSystem['keys']): Promise<FakeSystem> {
  const system = new FakeSystem(rig.app, 'vectors', manifest, keys);
  system.instance = name;
  system.behaviour.roots = [root(name)];
  if (keys === undefined) await pairDirectly(rig, system);
  await system.start();
  await settle(5);
  return system;
}

describe('an instance turned off by an admin', () => {
  it('reads as disconnected and is never the default', () => {
    expect(liveStatus({ status: 'connected', config: { value: {}, version: 1, setBy: ADMIN, setAt: 1 }, off: { by: ADMIN, at: 1 } }, true)).toBe('disconnected');
    const rows = [{ instance: InstanceName.parse('main'), status: 'connected' as const, pairedAt: 1, off: { by: ADMIN, at: 2 } }, { instance: DESK, status: 'connected' as const, pairedAt: 3 }];
    expect(defaultInstanceOf({}, rows)).toBe(DESK);
  });

  it('is asked to stop, routes no call, refuses its link, and comes back when turned on', async () => {
    const laptop = await instance(LAPTOP);
    await instance(DESK);
    expect(rig.router.connected(FS)).toEqual([LAPTOP, DESK]);

    const { record, changed } = await rig.admin.switchInstance({ system: FS, instance: LAPTOP }, false, ADMIN);
    expect(changed).toBe(true);
    expect(record.off?.by).toBe(ADMIN);
    expect(record.status).toBe('disconnected');
    await settle(5);
    expect(laptop.stops).toEqual(['shutdown']);
    expect(rig.instances.isOff({ system: FS, instance: LAPTOP })).toBe(true);
    // the router skips it, and refuses a call that names it
    expect(rig.router.connected(FS)).toEqual([DESK]);
    expect(await rig.router.route({ system: FS, args: {}, on: LAPTOP })).toEqual({ invalid: adminOff(FS, LAPTOP, [DESK]) });
    expect(await rig.router.route({ system: FS, args: {} })).toEqual({ instance: { system: FS, instance: DESK } });
    // the same again changes nothing
    expect((await rig.admin.switchInstance({ system: FS, instance: LAPTOP }, false, ADMIN)).changed).toBe(false);

    // its link is refused while it is off
    laptop.drop();
    await settle(5);
    await expect(instance(LAPTOP, laptop.keys)).rejects.toThrow(/turned off by an admin/);

    // turned on: it connects again
    const on = await rig.admin.switchInstance({ system: FS, instance: LAPTOP }, true, ADMIN);
    expect(on.record.off).toBeUndefined();
    expect(rig.instances.isOff({ system: FS, instance: LAPTOP })).toBe(false);
    await instance(LAPTOP, laptop.keys);
    expect([...rig.router.connected(FS)].sort()).toEqual([DESK, LAPTOP]);
  });

  it('stays off across a restart (read back at reconcile)', async () => {
    await instance(LAPTOP);
    await rig.admin.switchInstance({ system: FS, instance: LAPTOP }, false, ADMIN);
    // a hub starting again over the same store: nothing known until it reads the rows at reconcile
    const again = new InstanceKeeper({ store: rig.store, bus: rig.bus, catalog: rig.catalog, links: rig.links });
    expect(again.isOff({ system: FS, instance: LAPTOP })).toBe(false);
    await again.reconcile();
    expect(again.isOff({ system: FS, instance: LAPTOP })).toBe(true);
  });

  it('refuses an unknown instance', async () => {
    await expect(rig.admin.switchInstance({ system: FS, instance: DESK }, false, ADMIN)).rejects.toThrow(/no instance/);
  });
});
