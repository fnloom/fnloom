/**
 * Hub events over a real link (the link module's rig, an in-process socket): the welcome's `features`, a system's
 * `emitEvents` under its `events` grant, `eventsOn` once its contract is taken, `hubEvents` from its durable consumer,
 * and older systems left exactly as they were: protocol 1 and contracts without events are sent nothing new.
 */
import { createPluginHost } from '@ayepi/plugin';
import { server, spec } from '@ayepi/core';
import { harnessRegistry, IDS, LINK_PROTOCOL, MAIN_INSTANCE, RunId, SystemName, type EventDecl, type Manifest } from '@fnloom/core';
import { event, g, system } from '@fnloom/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { manifestFor } from '../catalog/fixtures.ts';
import { FakeSystem, linkRig, pairDirectly, type LinkRig } from '../link/rig.ts';
import { memoryLog, settle } from '../testing.ts';
import { EventCatalog } from './catalog.ts';
import { EventConsumers } from './consumers.ts';
import { eventsLinkPlugin, SystemListeners } from './link.ts';
import { EventService } from './service.ts';

const Saved = g.obj({ note: g.field(g.text(), { docs: 'The note.' }), owner: g.field(g.text(), { docs: 'Its owner.' }) });
const notes = system('notes', { description: 'Notes.', grants: { hub: ['events'] } }).with({
  events: { 'note.saved': event({ description: 'A note was saved.', title: 'Note {{note}} saved', payload: Saved, audience: 'members', sample: { note: 'n1', owner: 'act_1' } }) },
  listens: ['hub/run.settled', 'hub/identity.changed'],
});
const quiet = system('quiet', { description: 'Emits without the grant.' }).with({
  events: { 'thing.done': event({ description: 'A thing.', title: 'Thing', payload: g.obj({ id: g.text() }), audience: 'members', sample: { id: '1' } }) },
});
const plain = system('plain', { description: 'From before events.' });

let rig: LinkRig;
let app: ReturnType<typeof server>;
let service: EventService;
let listeners: SystemListeners;
let consumers: EventConsumers;

beforeEach(async () => {
  rig = await linkRig({ review: { FNLOOM_GRANTS: 'enforce' } });
  // the link module's plugin and this module's, on one server, as the hub installs them
  app = server(spec({ endpoints: {} }), [], { peers: rig.links.peers });
  const host = createPluginHost(app);
  await host.install(rig.plugin);
  const log = memoryLog().log;
  const catalog = new EventCatalog({ store: rig.store, clock: () => rig.time.now, log, manifest: (name) => rig.catalog.manifest(name) });
  await catalog.syncNative();
  service = new EventService({ store: rig.store, bus: rig.bus, clock: () => rig.time.now, log, catalog, boot: 'hub_a' });
  consumers = new EventConsumers({ store: rig.store, clock: () => rig.time.now, log, behind: () => Promise.resolve() });
  listeners = new SystemListeners({ links: () => rig.links, catalog: () => rig.catalog, events: () => catalog, consumers: () => consumers, grants: () => rig.grants, log });
  rig.bus.subscribe('system.contract', ({ system: name }) => listeners.contractChanged(name));
  rig.links.onChange((change) => { void listeners.connected(change.system, change.connected); });
  await host.install(eventsLinkPlugin({ store: () => rig.store, service: () => service, grants: () => rig.grants }));
});
afterEach(async () => {
  await listeners.stop();
  await consumers.stop();
  await rig.stop();
});

async function started(contract: Parameters<typeof manifestFor>[0], protocol = LINK_PROTOCOL): Promise<FakeSystem> {
  const manifest: Manifest = await manifestFor(contract);
  const fake = new FakeSystem(app, contract.name, manifest);
  await pairDirectly(rig, fake);
  if (protocol !== LINK_PROTOCOL) fake.speaks = { protocol, protocols: { min: protocol, max: protocol } };
  await fake.start();
  await settle(20);
  return fake;
}

describe('hub events on the link', () => {
  it('welcomes with the events feature, takes a system\'s emits, and tells it which of its events are on', async () => {
    const fake = new FakeSystem(app, 'notes', await manifestFor(notes));
    await pairDirectly(rig, fake);
    const welcome = await fake.connect();
    expect(welcome).toMatchObject({ features: ['events', 'refs', 'dataBatch'] });
    await fake.sdk.call('manifest', fake.manifest);
    await settle(20);
    expect(fake.eventsOn.at(-1)).toEqual(['note.saved']);
    const answer = await fake.sdk.call('emitEvents', { events: [{ name: 'note.saved', payload: { note: 'n1', owner: 'act_1' } }, { name: 'note.saved', payload: { note: 'n2' } }] });
    expect(answer.results.map((result) => result.stored)).toEqual([true, false]);
    expect(answer.results[1]).toMatchObject({ why: 'invalid' });
    expect(await rig.store.table('events').find({ where: { name: 'notes/note.saved' }, limit: 5 })).toMatchObject({ items: [{ system: 'notes', instance: MAIN_INSTANCE, payload: { note: 'n1', owner: 'act_1' } }] });
  });

  it('refuses emits from a system without the events grant, as any call past its grants', async () => {
    const fake = await started(quiet);
    await expect(fake.sdk.call('emitEvents', { events: [{ name: 'thing.done', payload: { id: '1' } }] })).rejects.toMatchObject({ status: 403 });
  });

  it('tells a system whose live grants lack events that none are on, and tells it again once they have it', async () => {
    const fake = await started(quiet);
    // its emits would only be refused (one refusal each): it is told nothing is on, so it doesn't send them
    expect(fake.eventsOn.at(-1)).toEqual([]);
    const told = fake.eventsOn.length;
    // nothing changed for it: not told again
    await listeners.regranted();
    expect(fake.eventsOn).toHaveLength(told);
    // its new contract's events grant is approved (the live grants now have it): it is told what is on
    const name = SystemName.parse('quiet');
    const review = await rig.store.table('systemReviews').get(name);
    const manifest = await rig.catalog.manifest(name);
    const live = review?.live ?? { version: manifest?.version ?? '0.0.0', hash: manifest?.hash ?? '', grants: { hub: [] }, runtime: [], by: IDS.actor.parse('act_admin'), at: rig.time.now };
    await rig.store.table('systemReviews').put({ ...(review ?? {}), system: name, live: { ...live, grants: { hub: ['events'] } }, updatedAt: rig.time.now });
    await listeners.regranted();
    await settle(20);
    expect(fake.eventsOn.at(-1)).toEqual(['thing.done']);
  });

  it('records an emit of an undeclared event or another system\'s run as a refusal', async () => {
    const fake = await started(notes);
    const answer = await fake.sdk.call('emitEvents', { events: [{ name: 'note.gone', payload: {} }, { name: 'note.saved', payload: { note: 'n', owner: 'o' }, run: RunId.parse('run_nope') }] });
    expect(answer.results.map((result) => result.why)).toEqual(['undeclared', 'not-yours']);
    expect(await rig.store.table('refusals').count({ system: SystemName.parse('notes') })).toBe(2);
  });

  it('delivers what a system listens to through its durable consumer, again after a failed batch', async () => {
    const fake = await started(notes);
    await consumers.get('system:notes')?.step();
    // another system's run is not for notes; the hub's identity is everyone's
    await service.emit({ system: SystemName.parse('hub') }, { name: 'run.settled', payload: { run: 'run_1', fn: 'hub/x', system: 'hub', status: 'done', by: 'act_1', ms: 5, cost: 0, notified: false } });
    await service.emit({ system: SystemName.parse('hub') }, { name: 'identity.changed', payload: { name: 'Home' } });
    fake.failHubEvents = 1;
    expect(await consumers.get('system:notes')?.step()).toBe('failed');
    expect(await consumers.get('system:notes')?.step()).toBe('idle');
    expect(fake.hubEvents).toHaveLength(1);
    expect(fake.hubEvents[0]).toMatchObject({ consumer: 'system:notes', events: [{ name: 'hub/identity.changed', payload: { name: 'Home' } }] });
    expect(fake.hubEvents[0]?.events).toHaveLength(1);
  });

  it('pauses a listening system\'s consumer while it is away, and catches it up when it is back', async () => {
    const fake = await started(notes);
    const handle = consumers.get('system:notes');
    await handle?.step();
    fake.drop();
    await settle(10);
    await service.emit({ system: SystemName.parse('hub') }, { name: 'identity.changed', payload: { name: 'Away' } });
    expect(await handle?.step()).toBe('paused');
    await fake.start();
    await settle(20);
    await handle?.step();
    expect(fake.hubEvents.flatMap((batch) => batch.events.map((one) => one.payload?.['name']))).toEqual(['Away']);
  });

  it('leaves older systems as they were: nothing new to a protocol-1 system or a contract without events', async () => {
    const old = await started(notes, 1);
    const before = await started(plain);
    await service.emit({ system: SystemName.parse('hub') }, { name: 'identity.changed', payload: { name: 'Home' } });
    await consumers.get('system:notes')?.step();
    expect([old.hubEvents, old.eventsOn, before.hubEvents, before.eventsOn]).toEqual([[], [], [], []]);
    // a plain system's manifest carries none of the new keys, so it is the manifest it always was
    expect('emits' in before.manifest || 'listens' in before.manifest).toBe(false);
  });

  it('keeps a family\'s payload one shape across systems: a second system declaring it differently is left out', async () => {
    const r = harnessRegistry();
    const family = (props: Record<string, ReturnType<typeof r.text>>): EventDecl => ({
      name: 'mail.received', family: 'mail.received', description: 'Mail came.', title: 'Mail', payload: r.obj(props).toJSON(), audience: 'members', sample: { id: '1' },
    });
    const catalog = new EventCatalog({ store: rig.store, clock: () => rig.time.now, log: memoryLog().log, manifest: () => Promise.resolve(undefined) });
    await catalog.declare(SystemName.parse('gmail'), [family({ id: r.text() })], 'declared');
    await catalog.declare(SystemName.parse('outlook'), [family({ id: r.text(), extra: r.text() })], 'declared');
    expect(await catalog.get('gmail/mail.received')).toBeDefined();
    expect(await catalog.get('outlook/mail.received')).toBeUndefined();
  });
});
