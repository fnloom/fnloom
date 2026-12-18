import { ActorId, InstanceName, MAIN_INSTANCE, QualifiedName, ResourceUri, Session, SessionId, SystemName, type Manifest, type ResourceRoot, type SessionInstances } from '@fnloom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN, instanceRow, manifestFor, systemRow, vectors } from '../catalog/fixtures.ts';
import { settle } from '../testing.ts';
import { LinkKindDescriber } from './describer.ts';
import { migrateLegacyInstances } from './migrate.ts';
import { FakeSystem, linkRig, pairDirectly, type LinkRig } from './rig.ts';
import { ambiguous, authorityInstance, turnedOff, urisIn } from './router.ts';
import { defaultInstanceOf, liveStatus, systemStatus } from './status.ts';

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

/** A paired, connected instance of the vectors system serving one root under its own name (a worker replica with `role`). */
async function instance(name: InstanceName, role?: 'worker'): Promise<FakeSystem> {
  const system = new FakeSystem(rig.app, 'vectors', manifest);
  system.instance = name;
  system.role = role;
  system.behaviour.roots = [root(name)];
  await pairDirectly(rig, system);
  await system.start();
  await settle(5);
  return system;
}

/** An instance's root: its name is the URI's authority, as the SDK writes fleet URIs. */
function root(name: InstanceName): ResourceRoot {
  return { uri: ResourceUri.parse(`file://${name}/work`), name: `${name} work`, description: 'w', index: 'none', ignore: [], watch: false };
}

describe('many instances of one system', () => {
  it('keeps an instance\'s roots on its row through a reconnect that serves none until it started', async () => {
    const laptop = await instance(LAPTOP);
    await settle(5);
    const kept = [{ name: 'laptop work', path: 'file://laptop/work' }];
    expect((await rig.instances.get({ system: FS, instance: LAPTOP }))?.roots).toEqual(kept);
    laptop.drop();
    await settle(5);
    // it connects again before it has applied its config: none yet, which isn't its roots gone
    const again = new FakeSystem(rig.app, 'vectors', manifest, laptop.keys);
    again.instance = LAPTOP;
    again.boot = 'b-2';
    again.behaviour.roots = [];
    await again.start();
    await settle(5);
    expect(rig.bus.of('resources.roots').at(-1)).toMatchObject({ instance: 'laptop', roots: [], atConnect: true });
    expect((await rig.instances.get({ system: FS, instance: LAPTOP }))?.roots).toEqual(kept);
    // once it says its roots changed, what it serves then is kept, none included
    await rig.resources.refresh(FS, LAPTOP);
    await settle(5);
    expect((await rig.instances.get({ system: FS, instance: LAPTOP }))?.roots).toEqual([]);
  });

  it('keeps the last of two roots answers that come close together, never one read before the other was written', async () => {
    await instance(LAPTOP);
    await settle(5);
    const ref = { system: FS, instance: LAPTOP };
    await Promise.all([rig.instances.rememberRoots(ref, []), rig.instances.rememberRoots(ref, [root(LAPTOP)])]);
    expect((await rig.instances.get(ref))?.roots).toEqual([{ name: 'laptop work', path: 'file://laptop/work' }]);
  });

  it('keeps several instances connected at once, each with its own key, config and status', async () => {
    const laptop = await instance(LAPTOP);
    const desk = await instance(DESK);
    expect(rig.links.connections(FS).map((c) => c.instance)).toEqual(['laptop', 'desk']);
    expect(rig.router.connected(FS)).toEqual(['laptop', 'desk']);
    expect((await rig.store.table('systems').get(FS))?.status).toBe('connected');
    expect((await rig.instances.of(FS)).map((i) => [i.instance, i.status])).toEqual([['desk', 'connected'], ['laptop', 'connected']]);
    // each instance's config is its own, and goes only to it
    expect(await rig.config.set(FS, {}, ADMIN, LAPTOP)).toEqual({ version: 2 });
    await settle(5);
    expect(laptop.configured).toEqual([{ value: {}, version: 1 }, { value: {}, version: 2, previous: {} }]);
    expect(desk.configured).toEqual([{ value: {}, version: 1 }]);
    expect(await rig.config.current(FS, DESK)).toEqual({ value: {}, version: 1 });

    desk.drop();
    await settle(5);
    expect(rig.links.connections(FS).map((c) => c.instance)).toEqual(['laptop']);
    expect((await rig.instances.get({ system: FS, instance: DESK }))?.status).toBe('disconnected');
    expect((await rig.store.table('systems').get(FS))?.status).toBe('connected');
    laptop.drop();
    await settle(5);
    expect((await rig.store.table('systems').get(FS))?.status).toBe('disconnected');
  });

  it('lets a new connection of one instance replace only its own', async () => {
    const laptop = await instance(LAPTOP);
    await instance(DESK);
    const again = new FakeSystem(rig.app, 'vectors', manifest, laptop.keys);
    again.instance = LAPTOP;
    again.boot = 'b-2';
    await again.start();
    expect(rig.links.connections(FS).map((c) => `${c.instance}:${c.boot}`).sort()).toEqual(['desk:b-1', 'laptop:b-2']);
  });

  it('proves a key as the instance it was paired as, whatever name it asks for', async () => {
    const laptop = await instance(LAPTOP);
    laptop.drop();
    await settle(5);
    const renamed = new FakeSystem(rig.app, 'vectors', manifest, laptop.keys);
    renamed.instance = MAIN_INSTANCE;
    const welcome = await renamed.connect();
    expect(welcome).toMatchObject({ instance: 'laptop' });
    expect(rig.links.connection(FS, LAPTOP)).toBeDefined();
  });

  it('routes resources to the instance whose root holds the URI, and keeps changes to their own instance', async () => {
    const laptop = await instance(LAPTOP);
    const desk = await instance(DESK);
    laptop.behaviour.read = (uri) => ({ stat: { uri: ResourceUri.parse(uri), name: 'a', type: 'file', version: 'v1' }, text: { inline: 'from the laptop' } });
    desk.behaviour.read = (uri) => ({ stat: { uri: ResourceUri.parse(uri), name: 'a', type: 'file', version: 'v1' }, text: { inline: 'from the desk' } });
    expect(rig.resources.route(ResourceUri.parse('file://desk/work/a.md'))).toMatchObject({ system: 'vectors', instance: 'desk' });
    expect((await rig.resources.text(ResourceUri.parse('file://laptop/work/a.md'))).text).toBe('from the laptop');
    expect((await rig.resources.text(ResourceUri.parse('file://desk/work/a.md'))).text).toBe('from the desk');
    await desk.resourcesChanged([
      { uri: ResourceUri.parse('file://desk/work/a.md'), change: 'changed' },
      { uri: ResourceUri.parse('file://laptop/work/a.md'), change: 'changed' },
    ]);
    expect(rig.bus.of('resources.changed')).toEqual([{ system: 'vectors', changes: [{ uri: 'file://desk/work/a.md', change: 'changed' }] }]);
    desk.drop();
    await settle(5);
    expect(rig.resources.roots().map((r) => r.instance)).toEqual(['laptop']);
  });

  it('lists the fleet to its own instances: who is online, each config, and the types each owns', async () => {
    const laptop = await instance(LAPTOP);
    const desk = await instance(DESK);
    const row = { description: 'A row.', def: { name: 'obj', props: {} }, display: { label: 'Row' }, methods: [] };
    const patched = await laptop.sdk.call('patch', { hash: 'h-laptop', upsert: { types: [{ ...row, name: 'laptop.rows', instance: LAPTOP }] }, remove: {} });
    expect(patched.refused).toEqual([]);
    desk.drop();
    await settle(5);
    const fleet = await laptop.sdk.call('fleet', {});
    expect(fleet.map((member) => [member.instance, member.online, member.types.map((type) => type.name)])).toEqual([
      ['desk', false, []],
      ['laptop', true, ['vectors/laptop.rows']],
    ]);
    expect(fleet[1]?.config).toEqual({});
  });

  it('describes a fn of a kind on the instance it belongs to, and on the default one otherwise', async () => {
    const laptop = await instance(LAPTOP);
    const desk = await instance(DESK);
    const answer = (who: string) => () => ({ problems: [who] });
    laptop.behaviour.describe = answer('laptop');
    desk.behaviour.describe = answer('desk');
    const describer = new LinkKindDescriber(rig.links);
    const kind = QualifiedName.parse('vectors/query');
    expect(await describer.describe(kind, {}, DESK)).toEqual({ problems: ['desk'] });
    expect(await describer.describe(kind, {}, LAPTOP)).toEqual({ problems: ['laptop'] });
    expect((await describer.describe(kind, {})).problems).toHaveLength(1);
    await expect(describer.describe(kind, {}, InstanceName.parse('gone'))).rejects.toThrow(/vectors gone is not connected/);
  });

  it('removes one instance and leaves the others', async () => {
    const laptop = await instance(LAPTOP);
    await instance(DESK);
    await rig.packages.removeInstance({ system: FS, instance: LAPTOP }, ADMIN);
    expect(laptop.stops).toEqual(['removed']);
    expect((await rig.instances.get({ system: FS, instance: LAPTOP }))?.status).toBe('removed');
    expect((await rig.store.table('systems').get(FS))?.status).toBe('connected');
    await expect(rig.packages.removeInstance({ system: FS, instance: InstanceName.parse('ghost') }, ADMIN)).rejects.toMatchObject({ status: 404 });
  });
});

describe('routing a call to an instance', () => {
  it('sends fns routed to replicas to the least busy worker replica, and never sends anything else to one', async () => {
    await instance(LAPTOP);
    const one = InstanceName.parse('worker-1');
    const two = InstanceName.parse('worker-2');
    // no replica yet: as `any`
    expect(await rig.router.route({ system: FS, args: {}, routing: { to: 'replicas' } })).toEqual({ instance: { system: FS, instance: 'laptop' } });
    await instance(one, 'worker');
    await instance(two, 'worker');
    expect(rig.router.connected(FS)).toEqual(['laptop']);
    expect(rig.router.replicas(FS)).toEqual(['worker-1', 'worker-2']);
    // replicas serve no resources: only the ordinary instance's root is known
    expect(rig.resources.roots().map((r) => r.instance)).toEqual(['laptop']);
    // an ordinary call has one choice still: the replicas don't count
    expect(await rig.router.route({ system: FS, args: {} })).toEqual({ instance: { system: FS, instance: 'laptop' } });
    const picked = [];
    for (let i = 0; i < 4; i += 1) picked.push(await rig.router.route({ system: FS, args: {}, routing: { to: 'replicas' } }));
    expect(picked.map((one) => ('instance' in one ? one.instance.instance : 'refused'))).toEqual(['worker-1', 'worker-2', 'worker-1', 'worker-2']);
    rig.router.settled({ system: FS, instance: two });
    rig.router.settled({ system: FS, instance: two });
    expect(await rig.router.route({ system: FS, args: {}, routing: { to: 'replicas' } })).toEqual({ instance: { system: FS, instance: 'worker-2' } });
  });

  it('needs no choice with one connected instance, and uses the default (or main) with none', async () => {
    expect(await rig.router.route({ system: FS, args: {} })).toEqual({ instance: { system: FS, instance: 'main' } });
    await instance(LAPTOP);
    expect(await rig.router.route({ system: FS, args: {} })).toEqual({ instance: { system: FS, instance: 'laptop' } });
  });

  it('picks by on, by a URI in the args, by the session pin and by the default, in that order', async () => {
    await instance(LAPTOP);
    await instance(DESK);
    const session = SessionId.parse('ses_1');
    expect(await rig.router.route({ system: FS, args: {}, on: DESK })).toEqual({ instance: { system: FS, instance: 'desk' } });
    expect(await rig.router.route({ system: FS, args: { path: 'file://laptop/work/a.md' } })).toEqual({ instance: { system: FS, instance: 'laptop' } });
    // URIs on two machines don't pick one
    expect(await rig.router.route({ system: FS, args: { from: 'file://laptop/work/a', to: 'file://desk/work/b' } })).toEqual({ invalid: ambiguous(FS, [LAPTOP, DESK]) });
    rig.router.pin(session, { system: FS, instance: DESK });
    expect(await rig.router.route({ system: FS, args: {}, session })).toEqual({ instance: { system: FS, instance: 'desk' } });
    // an explicit on still wins over the pin
    expect(await rig.router.route({ system: FS, args: {}, session, on: LAPTOP })).toEqual({ instance: { system: FS, instance: 'laptop' } });
    rig.router.pin(session, { system: FS });
    expect(await rig.router.route({ system: FS, args: {}, session })).toMatchObject({ invalid: { source: 'validation' } });
    await rig.instances.syncSystem(FS, { defaultInstance: LAPTOP });
    expect(await rig.router.route({ system: FS, args: {} })).toEqual({ instance: { system: FS, instance: 'laptop' } });
  });

  it('refuses an ambiguous call, or an instance that is not connected, as invalid input naming the choices', async () => {
    await instance(LAPTOP);
    await instance(DESK);
    expect(await rig.router.route({ system: FS, args: {} })).toEqual({
      invalid: { source: 'validation', problems: [{ path: 'on', message: 'vectors has several machines: say on=laptop or on=desk' }] },
    });
    expect(await rig.router.route({ system: FS, args: {}, on: InstanceName.parse('attic') })).toEqual({
      invalid: { source: 'validation', problems: [{ path: 'on', message: 'vectors has no connected instance attic: say on=laptop or on=desk' }] },
    });
  });

  /** A chat the hub keeps, with an instance choice (none: every instance on, nothing chosen). */
  async function chat(instances?: SessionInstances): Promise<SessionId> {
    const id = SessionId.parse(`ses_${String(Math.random()).slice(2, 10)}`);
    await rig.store.table('sessions').put(Session.parse({
      id, title: 'A chat', owner: ADMIN, agent: 'hub/chat', systems: 'all', participants: [], tools: [], context: [], status: 'idle', transcript: [],
      createdAt: 1, updatedAt: 1, archived: false, ...(instances === undefined ? {} : { instances }),
    }));
    return id;
  }
  const refusalOf = (routed: Awaited<ReturnType<typeof rig.router.route>>): string => ('invalid' in routed ? routed.invalid.problems[0]?.message ?? '' : '');

  it('never picks an instance in a chat that has not chosen: not the agent\'s on, not the default, not main', async () => {
    await instance(MAIN_INSTANCE);
    await instance(DESK);
    await rig.instances.syncSystem(FS, { defaultInstance: MAIN_INSTANCE });
    const session = await chat();
    // outside a chat the default still takes it
    expect(await rig.router.route({ system: FS, args: {} })).toEqual({ instance: { system: FS, instance: 'main' } });
    const asked = await rig.router.route({ system: FS, args: {}, session });
    expect(refusalOf(asked)).toMatch(/this chat hasn't chosen which to use, so don't pick one yourself \(not the first, not main\): ask the person with hub\/chat_instances/);
    // each machine is named with what it is: its roots, with their paths
    expect(refusalOf(asked)).toContain('desk: On an unnamed machine, roots: "desk work" file://desk/work.');
    expect(refusalOf(await rig.router.route({ system: FS, args: {}, session, on: MAIN_INSTANCE }))).toContain('ask the person');
    // the person's own file places the call
    expect(await rig.router.route({ system: FS, args: { path: 'file://desk/work/a.md' }, session })).toEqual({ instance: { system: FS, instance: 'desk' } });
    // a fn any instance may run the same way isn't held up
    expect(await rig.router.route({ system: FS, args: {}, session, routing: { to: 'any' } })).toMatchObject({ instance: { system: FS } });
    // the system's own run forwarding to the instance that holds what it is about goes there
    expect(await rig.router.route({ system: FS, args: {}, session, on: DESK, fromFleet: true })).toEqual({ instance: { system: FS, instance: 'desk' } });
  });

  it('uses the instance the chat chose, refuses the ones it turned off, and lets on pick among several it chose', async () => {
    await instance(LAPTOP);
    await instance(DESK);
    const attic = InstanceName.parse('attic');
    await instance(attic);
    const one = await chat({ [FS]: [DESK] });
    expect(await rig.router.route({ system: FS, args: {}, session: one })).toEqual({ instance: { system: FS, instance: 'desk' } });
    expect(await rig.router.route({ system: FS, args: {}, session: one, on: LAPTOP })).toEqual({ invalid: turnedOff(FS, LAPTOP, [DESK]) });
    expect(refusalOf(await rig.router.route({ system: FS, args: {}, session: one, on: LAPTOP }))).toBe('vectors laptop is turned off in this chat: don\'t use it unless the person turns it on in the chat\'s settings or picks it with hub/chat_instances. It uses on=desk.');
    // a fn owned by an instance the chat turned off is refused too
    expect(await rig.router.route({ system: FS, args: {}, session: one, routing: { to: 'instance', instance: LAPTOP } })).toMatchObject({ invalid: { source: 'validation' } });
    const two = await chat({ [FS]: [DESK, LAPTOP] });
    expect(await rig.router.route({ system: FS, args: {}, session: two })).toEqual({ invalid: ambiguous(FS, [LAPTOP, DESK]) });
    expect(await rig.router.route({ system: FS, args: {}, session: two, on: LAPTOP })).toEqual({ instance: { system: FS, instance: 'laptop' } });
    expect(await rig.router.route({ system: FS, args: {}, session: two, on: attic })).toEqual({ invalid: turnedOff(FS, attic, [DESK, LAPTOP]) });
    // even the system's own forwarding never reaches an instance the chat turned off
    expect(await rig.router.route({ system: FS, args: {}, session: one, on: LAPTOP, fromFleet: true })).toEqual({ invalid: turnedOff(FS, LAPTOP, [DESK]) });
  });

  it('finds URIs in nested args and reads instance names from their authority', () => {
    expect(urisIn({ a: ['x', 'file://desk/a', { b: 'http://example.com/q' }], n: 3, t: true, z: null })).toEqual(['file://desk/a', 'http://example.com/q']);
    expect(urisIn({ many: Array.from({ length: 100 }, (_, i) => `file://h/${i}`) })).toHaveLength(64);
    expect(authorityInstance('file://Desk/a', [DESK])).toBe('desk');
    expect(authorityInstance('file:///C:/a', [DESK])).toBeUndefined();
    expect(authorityInstance('file://other/a', [DESK])).toBeUndefined();
    expect(authorityInstance('not a uri', [DESK])).toBeUndefined();
  });
});

describe('statuses', () => {
  it('works an instance status out of its row and connection, and a system status out of its instances', () => {
    expect(liveStatus({ status: 'removed', config: undefined }, true)).toBe('removed');
    expect(liveStatus({ status: 'connected' }, false)).toBe('disconnected');
    expect(liveStatus({ status: 'disconnected' }, true)).toBe('needs-config');
    expect(liveStatus({ status: 'disconnected', config: { value: {}, version: 1, setBy: ADMIN, setAt: 1 } }, true)).toBe('connected');
    expect(systemStatus(['disconnected', 'needs-config'])).toBe('needs-config');
    expect(systemStatus(['disconnected', 'connected', 'needs-config'])).toBe('connected');
    expect(systemStatus(['removed', 'disconnected'])).toBe('disconnected');
    expect(systemStatus(['removed'])).toBe('removed');
    expect(systemStatus([])).toBe('removed');
  });

  it('picks a default instance: the system’s choice, else main, else the first paired', () => {
    const rows = [
      { instance: DESK, status: 'connected' as const, pairedAt: 5 },
      { instance: LAPTOP, status: 'connected' as const, pairedAt: 2 },
      { instance: MAIN_INSTANCE, status: 'removed' as const, pairedAt: 1 },
    ];
    expect(defaultInstanceOf({ defaultInstance: DESK }, rows)).toBe('desk');
    expect(defaultInstanceOf({}, rows)).toBe('laptop');
    expect(defaultInstanceOf({}, [...rows, { instance: MAIN_INSTANCE, status: 'connected' as const, pairedAt: 9 }])).toBe('main');
    expect(defaultInstanceOf({ defaultInstance: InstanceName.parse('gone') }, [])).toBeUndefined();
  });
});

describe('moving build 1 rows onto instances', () => {
  it('gives a system row that still holds a key its main instance, once', async () => {
    const legacy = {
      ...systemRow('shop', 'connected'), keyFingerprint: 'fp-shop', publicKey: 'pk-shop', address: '10.0.0.1', lastSeenAt: 5, pairedAt: 1, pairedBy: ADMIN,
      config: { value: { currency: 'EUR' }, version: 2, setBy: ADMIN, setAt: 3 },
    };
    await rig.store.table('systems').put(legacy);
    await rig.store.table('systems').put(systemRow('fresh', 'disconnected'));
    expect(await migrateLegacyInstances(rig.store, rig.log)).toBe(1);
    const shopName = SystemName.parse('shop');
    expect(await rig.store.table('instances').get({ system: shopName, instance: MAIN_INSTANCE })).toMatchObject({
      keyFingerprint: 'fp-shop', publicKey: 'pk-shop', address: '10.0.0.1', lastSeenAt: 5, pairedBy: ADMIN, config: { version: 2 }, status: 'disconnected',
    });
    const moved = await rig.store.table('systems').get(shopName);
    expect(moved).not.toHaveProperty('keyFingerprint');
    expect(moved?.status).toBe('disconnected');
    expect(await migrateLegacyInstances(rig.store, rig.log)).toBe(0);
    // an instance already there is kept
    await rig.store.table('systems').put(legacy);
    await rig.store.table('instances').put(instanceRow('shop', 'connected', { keyFingerprint: 'kept' }));
    await migrateLegacyInstances(rig.store, rig.log);
    expect((await rig.store.table('instances').get({ system: shopName, instance: MAIN_INSTANCE }))?.keyFingerprint).toBe('kept');
    expect(ActorId.safeParse(moved?.actor).success).toBe(true);
  });
});
