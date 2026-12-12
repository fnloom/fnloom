/**
 * Hub events as systems hear them (`events.ts`): the `fns` event tells new fns from fns saved again (`changed`), and
 * the update that settles a run says whether it, or a run under it, told its person something (`notified`); a record
 * change reaches only its type's own system, when it takes them, speaks link protocol 2 and didn't make the change.
 * With several hubs on the same data, each event reaches every connected system once, whichever hub it is connected to.
 */
import { FnDecl, IDS, noFnStats, QualifiedName, RunId, SystemName, type FnRecord, RecordChange, SystemEvent } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { RecordingBus, memoryLog, settle } from '../testing.ts';
import { memoryPubSub } from '@ayepi/work';
import { BusRelay } from '../bus/relay.ts';
import { crossHubEvents } from '../api/events.ts';
import { fnsEvent, SYSTEM_BUS_EVENTS, SystemEventRelay } from './events.ts';

const q = (name: string) => QualifiedName.parse(name);

/** A fn record as the catalog reports a change: only its name is read. */
function record(name: string): FnRecord {
  return {
    name: q(name), system: SystemName.parse('a'), version: 'h', origin: 'runtime', available: true, paused: false, disabled: false, stats: noFnStats(), updatedAt: 1,
    decl: FnDecl.parse({
      name: name.split('/')[1], description: 'd', kind: 'native', args: { name: 'any' }, returns: { name: 'any' }, deps: [], handlers: {}, progress: { type: 'none' },
      operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: [],
    }),
  };
}

/** A relay to one connected system that hears every event, recording what it is sent. */
function relay() {
  const bus = new RecordingBus();
  const heard: SystemEvent[] = [];
  const peer = { call: (_endpoint: string, event: unknown) => { heard.push(SystemEvent.parse(event)); return Promise.resolve(); } };
  const links = { connected: () => [{ system: SystemName.parse('timer'), peer }] };
  const catalog = { manifest: () => Promise.resolve({ events: ['fns', 'run'] }) };
  const stop = new SystemEventRelay({ bus, links, catalog, log: memoryLog().log });
  return { bus, heard, stop };
}

describe('the fns event', () => {
  it('lists new fns as added and fns saved again (or whose availability moved) as changed', () => {
    expect(fnsEvent({ added: [q('a/new'), q('a/again')], removed: [q('a/gone')], updated: [q('a/again')], fns: [record('a/new'), record('a/again'), record('a/moved')] })).toEqual({
      type: 'fns', added: ['a/new'], removed: ['a/gone'], changed: ['a/again', 'a/moved'],
    });
    expect(fnsEvent({ added: [], removed: [], fns: [] })).toEqual({ type: 'fns', added: [], removed: [], changed: [] });
  });

  it('is sent for a save that only changed a fn', async () => {
    const { bus, heard } = relay();
    bus.publish('catalog.changed', { added: [q('timer/weekly')], removed: [], updated: [q('timer/weekly')], fns: [] });
    await settle();
    expect(heard).toEqual([{ type: 'fns', added: [], removed: [], changed: ['timer/weekly'] }]);
  });
});

describe('the run event', () => {
  it('says on the settling update whether the run, or a run under it, notified its person', async () => {
    const { bus, heard } = relay();
    const top = RunId.parse('run_top');
    const quiet = RunId.parse('run_quiet');
    bus.publish('run.notified', { runs: [RunId.parse('run_child'), top] });
    bus.publish('run.update', { run: top, fn: q('timer/weekly'), update: { type: 'status', status: 'running' } });
    bus.publish('run.update', { run: top, fn: q('timer/weekly'), update: { type: 'status', status: 'done' } });
    bus.publish('run.update', { run: quiet, fn: q('timer/weekly'), update: { type: 'status', status: 'failed' } });
    await settle();
    expect(heard.map((event) => (event.type === 'run' ? [event.run, event.notified] : []))).toEqual([[top, undefined], [top, true], [quiet, false]]);
  });
});

describe('record changes', () => {
  const NOTE = q('notes/Note');
  const change = (bySystem?: string): RecordChange => ({
    type: NOTE, id: IDS.record.parse('rec_000001'), change: 'updated', version: 2, before: { title: 'a' }, after: { title: 'b' }, by: IDS.actor.parse('act_ann'),
    ...(bySystem === undefined ? {} : { bySystem: SystemName.parse(bySystem) }), at: 5,
  });

  /** A relay over connected systems, each recording the record changes it is sent. */
  function world(options: { takes?: boolean; protocol?: number } = {}) {
    const bus = new RecordingBus();
    const heard: Array<{ system: string; change: RecordChange }> = [];
    const connection = (system: string, protocol?: number) => ({
      system: SystemName.parse(system), ...(protocol === undefined ? {} : { protocol }),
      peer: { call: (endpoint: string, body: unknown) => { if (endpoint === 'recordChanged') { heard.push({ system, change: RecordChange.parse(body) }); } return Promise.resolve(); } },
    });
    const links = { connected: () => [connection('notes', options.protocol ?? 2), connection('notes', options.protocol ?? 2), connection('other')] };
    const catalog = { manifest: (system: SystemName) => Promise.resolve(system === 'notes' && options.takes !== false ? { events: [], recordChanges: true as const } : { events: [] }) };
    new SystemEventRelay({ bus, links, catalog, log: memoryLog().log });
    return { bus, heard };
  }

  it("goes to every instance of the type's own system, and no other", async () => {
    const { bus, heard } = world();
    bus.publish('record.changed', { change: change('other') });
    bus.publish('record.changed', { change: change() });
    await settle();
    expect(heard.map((h) => [h.system, h.change.bySystem])).toEqual([['notes', 'other'], ['notes', 'other'], ['notes', undefined], ['notes', undefined]]);
    expect(heard[0]?.change).toEqual(change('other'));
  });

  it('is not sent for a change the system made itself, to a system that takes none, or over link protocol 1', async () => {
    const own = world();
    own.bus.publish('record.changed', { change: change('notes') });
    const none = world({ takes: false });
    none.bus.publish('record.changed', { change: change() });
    const old = world({ protocol: 1 });
    old.bus.publish('record.changed', { change: change() });
    await settle();
    expect([own.heard, none.heard, old.heard]).toEqual([[], [], []]);
  });
});

describe('several hubs on the same data', () => {
  const NOTE = q('notes/Note');
  const change: RecordChange = { type: NOTE, id: IDS.record.parse('rec_000001'), change: 'updated', version: 2, before: {}, after: { title: 'b' }, by: IDS.actor.parse('act_ann'), at: 5 };

  /** One hub: its bus, its cross-hub relay on the shared channel, and the systems connected to it, recording what each hears. */
  function hub(pubsub: ReturnType<typeof memoryPubSub>, boot: string, systems: readonly string[], heard: string[]) {
    const bus = new RecordingBus();
    const cross = new BusRelay({ bus, pubsub, boot, events: crossHubEvents(), log: memoryLog().log, flushEvery: 5 });
    cross.start();
    const links = {
      connected: () => systems.map((system) => ({
        system: SystemName.parse(system), protocol: 2,
        peer: { call: (endpoint: string, body: unknown) => { heard.push(`${boot}:${system}:${endpoint === 'event' ? SystemEvent.parse(body).type : endpoint}`); return Promise.resolve(); } },
      })),
    };
    const catalog = { manifest: (system: SystemName) => Promise.resolve(system === 'notes' ? { events: ['run'], recordChanges: true as const } : { events: ['run'] }) };
    const systemEvents = new SystemEventRelay({ bus, remote: cross.remote, links, catalog, log: memoryLog().log });
    return { bus, stop: () => { systemEvents.stop(); cross.stop(); } };
  }

  it('each event reaches the systems connected to every hub, each exactly once, from whichever hub it happened on', async () => {
    const pubsub = memoryPubSub();
    const heard: string[] = [];
    const a = hub(pubsub, 'hub_a', ['timer'], heard);
    const b = hub(pubsub, 'hub_b', ['notes', 'timer'], heard);
    // a record saved on hub a reaches its system, connected to hub b only
    a.bus.publish('record.changed', { change });
    // a run on hub b reaches the systems on both hubs, once each
    b.bus.publish('run.update', { run: RunId.parse('run_1'), fn: q('timer/weekly'), update: { type: 'status', status: 'running' } });
    await settle(60);
    expect(heard.sort()).toEqual(['hub_a:timer:run', 'hub_b:notes:recordChanged', 'hub_b:notes:run', 'hub_b:timer:run']);
    a.stop();
    b.stop();
  });

  it('crosses every event systems hear, and never a system\'s audit entry (the hub it was recorded on keeps it)', () => {
    expect(crossHubEvents()).toEqual(expect.arrayContaining([...SYSTEM_BUS_EVENTS]));
    expect(crossHubEvents()).not.toContain('system.audit');
  });
});
