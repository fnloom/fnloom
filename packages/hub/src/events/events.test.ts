/**
 * The hub's event log end to end on a real store: the emit path (validation, off, rate caps and the dropped rollup,
 * seq order, dedupe), durable consumers (at least once, gaps from commit order, poison after ten failures, a lease
 * handed between two hubs on one store, a stored event on one hub waking the consumer on another over the shared
 * channel), audiences judged at read time, and retention.
 */
import { memoryPubSub } from '@ayepi/work';
import {
  ActorId, EVENT_BEHIND_AGE, EVENT_PAGE, EVENT_POISON_AFTER, EventDecl, eventHour, harnessRegistry, IDS, QualifiedName, RunId, SessionId, SystemName, type EventRecord, type EventView, type JsonObject, type Manifest, type Session,
} from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { openScope, type AccessScope } from '../access/index.ts';
import { crossHubEvents } from '../api/events.ts';
import { BusRelay } from '../bus/relay.ts';
import { openTestStore } from '../store/fixtures.ts';
import type { HubStore } from '../store/index.ts';
import { memoryLog, RecordingBus, settle } from '../testing.ts';
import { NamedLeases } from '../updates/ownership.ts';
import { AudienceJudge } from './audience.ts';
import { catalogStoredEvents, EventCatalog } from './catalog.ts';
import { ConsumerPaused, EventConsumers, hears, pokedEvent } from './consumers.ts';
import { sweepEvents } from './retention.ts';
import { EventService, raiseSeqFloor, SEQ_KEY, type EmitDone, type EventServiceDeps } from './service.ts';
import { createTelemetry } from '../telemetry/index.ts';
import { observeEvent } from '../telemetry/instrument.ts';

const r = harnessRegistry();
const ANN = ActorId.parse('act_ann');
const BOB = ActorId.parse('act_bob');
const NOTES = SystemName.parse('notes');

const decl = (over: Partial<EventDecl> = {}): EventDecl => EventDecl.parse({
  name: 'note.saved', description: 'A note was saved.', title: 'Note {{title}} saved',
  payload: r.obj({ note: r.text(), title: r.text(), owner: r.text() }).toJSON(),
  audience: { person: 'owner' }, subject: { kind: 'resource', field: 'note' }, sample: { note: 'n1', title: 'Hi', owner: 'act_ann' }, ...over,
});

function manifestWith(emits: EventDecl[], hash = 'h1'): Manifest {
  return {
    name: NOTES, version: '1', description: '', hash, types: [], settings: [], attachments: [], kinds: [], fns: [], context: [], hooks: [], mentions: [], sectioners: [], actions: [],
    events: [], resources: false, config: { name: 'obj', props: {} }, requires: [], emits,
  };
}

interface World {
  readonly store: HubStore;
  readonly bus: RecordingBus;
  readonly catalog: EventCatalog;
  readonly service: EventService;
  now: number;
  manifest: Manifest;
}

/** The stored event an emit made (it must have stored one). */
async function storedOf(w: World, done: EmitDone): Promise<EventRecord> {
  if (done.id === undefined) throw new Error(`not stored: ${done.why ?? ''} ${done.problem ?? ''}`);
  const record = await w.store.table('events').get(done.id);
  if (record === undefined) throw new Error(`no event ${done.id}`);
  return record;
}

const worlds: Array<{ stop: () => Promise<void> }> = [];
afterEach(async () => { for (const one of worlds.splice(0)) await one.stop(); });

async function world(options: { store?: HubStore; boot?: string; emits?: EventDecl[]; counted?: EventServiceDeps['counted'] } = {}): Promise<World> {
  const store = options.store ?? await openTestStore();
  const bus = new RecordingBus();
  const state = { now: Date.parse('2026-12-12T10:00:00Z'), manifest: manifestWith(options.emits ?? [decl()]) };
  const log = memoryLog().log;
  const catalog = new EventCatalog({ store, clock: () => state.now, log, manifest: (system) => Promise.resolve(system === NOTES ? state.manifest : undefined) });
  const service = new EventService({ store, bus, clock: () => state.now, log, catalog, boot: options.boot ?? 'hub_a', ...(options.counted === undefined ? {} : { counted: options.counted }) });
  await catalog.syncNative();
  await catalog.syncSystem(NOTES);
  return {
    store, bus, catalog, service,
    get now() { return state.now; }, set now(at: number) { state.now = at; },
    get manifest() { return state.manifest; }, set manifest(manifest: Manifest) { state.manifest = manifest; },
  };
}

const emit = (w: World, payload: JsonObject, more: { dedupe?: string; run?: RunId } = {}) =>
  w.service.emit({ system: NOTES, ...(more.run === undefined ? {} : { run: more.run }) }, { name: 'note.saved', payload, ...(more.dedupe === undefined ? {} : { dedupe: more.dedupe }) });

const note = (n: number, owner: string = ANN): JsonObject => ({ note: `n${String(n)}`, title: `Note ${String(n)}`, owner });

function consumers(w: World, more: { leases?: NamedLeases; behind?: Array<Record<string, unknown>> } = {}): EventConsumers {
  const made = new EventConsumers({
    store: w.store, clock: () => w.now, log: memoryLog().log, pollActive: 5, pollIdle: 20, backoffMax: 5,
    ...(more.leases === undefined ? {} : { leases: more.leases }),
    behind: (report) => { more.behind?.push(report); return Promise.resolve(); },
  });
  worlds.push({ stop: () => made.stop() });
  return made;
}

describe('emitting', () => {
  it('stores a valid event with a hub-wide seq, its source, audience, subject and rendered title', async () => {
    const w = await world();
    const first = await emit(w, note(1));
    const second = await emit(w, note(2));
    expect(first).toMatchObject({ stored: true, seq: 1 });
    expect(second.seq).toBe(2);
    const stored = await storedOf(w, first);
    expect(stored).toMatchObject({
      name: 'notes/note.saved', system: 'notes', title: 'Note Note 1 saved', depth: 0, sensitivity: 'normal', audOwner: ANN,
      aud: [{ kind: 'person', person: ANN }], subjectKind: 'resource', subjectId: 'n1', subjectKey: 'resource:n1', payload: note(1),
    });
    expect(w.bus.of('event').map((one) => one.seq)).toEqual([1, 2]);
  });

  it('drops (never refuses) what it can\'t store: unknown keys, too big, off, undeclared, and counts each', async () => {
    const w = await world();
    expect(await emit(w, { ...note(1), extra: 'x' })).toMatchObject({ stored: false, why: 'invalid' });
    expect(await emit(w, { ...note(1), title: 'x'.repeat(70_000) })).toMatchObject({ stored: false, why: 'size' });
    expect(await w.service.emit({ system: NOTES }, { name: 'note.gone', payload: {} })).toMatchObject({ stored: false, why: 'undeclared' });
    expect(await w.service.emit({ system: NOTES }, { name: 'other/note.saved', payload: note(1) })).toMatchObject({ stored: false, why: 'undeclared' });
    await w.catalog.setEnabled('notes/note.saved', false, ANN);
    expect(await emit(w, note(1))).toMatchObject({ stored: false, why: 'off' });
    await w.service.flush();
    const counts = await w.store.table('eventCounts').get({ name: 'notes/note.saved', hour: eventHour(w.now), boot: 'hub_a' });
    expect(counts).toMatchObject({ count: 0, dropped: 3, droppedBy: { invalid: 1, size: 1, off: 1 } });
    expect(await w.store.table('events').count({ system: NOTES })).toBe(0);
  });

  it('tells the hub\'s metrics of each event stored or dropped, by system and why', async () => {
    const telemetry = createTelemetry();
    const w = await world({ counted: observeEvent(telemetry) });
    await emit(w, note(1));
    await emit(w, { ...note(2), extra: 'x' });
    await w.service.emit({ system: NOTES }, { name: 'note.gone', payload: {} });
    const text = await telemetry.registry.render();
    expect(text).toContain('fnloom_events_total{system="notes",status="stored"} 1');
    expect(text).toContain('fnloom_events_total{system="notes",status="dropped"} 2');
    expect(text).toContain('fnloom_events_dropped_total{system="notes",reason="invalid"} 1');
    expect(text).toContain('fnloom_events_dropped_total{system="notes",reason="undeclared"} 1');
  });

  it('keeps a declared rate, dropping (and summing once a minute) what goes over', async () => {
    const w = await world({ emits: [decl({ rate: { perMinute: 3 } })] });
    const results = [];
    for (let n = 0; n < 5; n += 1) results.push((await emit(w, note(n))).stored);
    expect(results).toEqual([true, true, true, false, false]);
    await w.service.summarizeDrops();
    const dropped = (await w.store.table('events').find({ where: { name: 'hub/events.dropped' }, limit: 5 })).items;
    expect(dropped.map((one) => one.payload)).toEqual([{ system: 'notes', event: 'notes/note.saved', count: 2, why: 'rate' }]);
    // a new minute, room again
    w.now += 60_000;
    expect((await emit(w, note(9))).stored).toBe(true);
  });

  it('drops a second emit of one dedupe key within a day, and takes it again after', async () => {
    const w = await world();
    expect((await emit(w, note(1), { dedupe: 'acct:1' })).stored).toBe(true);
    expect(await emit(w, note(1), { dedupe: 'acct:1' })).toMatchObject({ stored: false, why: 'duplicate' });
    w.now += 86_400_001;
    expect((await emit(w, note(1), { dedupe: 'acct:1' })).stored).toBe(true);
  });

  it('stamps a run\'s person and chat from the run, and a cause\'s depth', async () => {
    const w = await world();
    const turn = IDS.turn.parse('trn_1');
    const run = RunId.parse('run_1');
    const chat = SessionId.parse('ses_1');
    await w.store.table('runs').put({
      id: run, fn: QualifiedName.parse('notes/save'), fnVersion: 'v1', kind: 'native', system: NOTES, root: run, turn, session: chat, key: 'k', actor: BOB, caller: BOB, args: {}, status: 'running',
      allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: 'interactive', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 1,
    });
    const caused = await emit(w, note(1), { run });
    const stored = await storedOf(w, caused);
    expect(stored).toMatchObject({ run, chat, actor: BOB });
    const next = await w.service.emit({ system: NOTES }, { name: 'note.saved', payload: note(2), cause: stored.id });
    expect((await storedOf(w, next)).depth).toBe(1);
  });

  it('keeps only the title and subject when the type keeps summaries', async () => {
    const w = await world();
    await w.catalog.update('notes/note.saved', { keep: 'summary' }, ANN);
    const done = await emit(w, note(1));
    const stored = await storedOf(w, done);
    expect(stored.payload).toBeUndefined();
    expect(stored.title).toBe('Note Note 1 saved');
  });
});

describe('data steps', () => {
  it('raise the seq counter to the newest stored event (a store moved without its counters), never lowering it', async () => {
    const w = await world();
    await emit(w, note(1));
    await emit(w, note(2));
    await w.store.ports.work.store.delete(SEQ_KEY);
    expect(await raiseSeqFloor(w.store)).toBe(2);
    expect((await emit(w, note(3))).seq).toBe(3);
    expect(await raiseSeqFloor(w.store)).toBe(0);
  });

  it('catalog the hub\'s own events again (a new version brings its own)', async () => {
    const w = await world();
    await w.store.table('eventTypes').removeWhere({ system: SystemName.parse('hub') });
    await catalogStoredEvents(w.store, w.catalog);
    expect((await w.store.table('eventTypes').get('hub/run.settled'))?.enabled).toBe(true);
  });
});

describe('the catalog', () => {
  it('takes new events at their default, keeps settings across updates, marks breaking payload changes and gone events', async () => {
    const w = await world({ emits: [decl(), decl({ name: 'note.archived', default: 'off' })] });
    expect((await w.catalog.get('notes/note.archived'))?.record.enabled).toBe(false);
    await w.catalog.setEnabled('notes/note.saved', false, ANN);
    // an additive change keeps the event as it is; a field removed breaks it
    w.manifest = manifestWith([decl({ payload: r.obj({ note: r.text(), title: r.text(), owner: r.text(), tags: r.optional(r.list(r.text())) }).toJSON() })], 'h2');
    await w.catalog.syncSystem(NOTES);
    expect((await w.catalog.get('notes/note.saved'))?.record).toMatchObject({ status: 'declared', enabled: false });
    expect((await w.catalog.get('notes/note.archived'))?.record.status).toBe('gone');
    w.manifest = manifestWith([decl({ payload: r.obj({ note: r.text(), owner: r.text() }).toJSON(), title: 'Note {{note}}' })], 'h3');
    await w.catalog.syncSystem(NOTES);
    expect((await w.catalog.get('notes/note.saved'))?.record.status).toBe('changed');
  });

  it('writes the hub\'s own events, chatty ones off', async () => {
    const w = await world();
    expect((await w.catalog.get('hub/run.settled'))?.record.enabled).toBe(true);
    expect((await w.catalog.get('hub/run.started'))?.record.enabled).toBe(false);
    expect((await w.catalog.get('hub/sign_in.refused'))?.record.listeners).toBe('admins');
  });
});

describe('consumers', () => {
  it('deliver every matching event at least once, in seq order, moving the cursor only once taken', async () => {
    const w = await world();
    const heard: EventView[] = [];
    const all = consumers(w);
    const handle = all.register({ id: 'test:one', kind: 'hub', filter: ['notes/note.saved'], handle: (events) => { heard.push(...events); return Promise.resolve(); } });
    expect(await handle.step()).toBe('idle');
    for (let n = 1; n <= 3; n += 1) await emit(w, note(n));
    expect(await handle.step()).toBe('idle');
    expect(heard.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect((await w.store.table('eventConsumers').get('test:one'))?.cursor).toBe(3);
    await handle.step();
    expect(heard).toHaveLength(3);
  });

  it('retry a failing handler without moving on, then park the event as poisoned after ten failures', async () => {
    const w = await world();
    const behind: Array<Record<string, unknown>> = [];
    const heard: number[] = [];
    let failing = true;
    const handle = consumers(w, { behind }).register({
      id: 'test:poison', kind: 'hub', filter: ['notes/*'],
      handle: (events) => {
        if (failing && events.some((event) => event.seq === 1)) return Promise.reject(new Error('nope'));
        heard.push(...events.map((event) => event.seq));
        return Promise.resolve();
      },
    });
    await handle.step();
    await emit(w, note(1));
    await emit(w, note(2));
    for (let attempt = 1; attempt < EVENT_POISON_AFTER; attempt += 1) expect(await handle.step()).toBe('failed');
    expect(heard).toEqual([]);
    expect((await w.store.table('eventConsumers').get('test:poison'))?.failures).toBe(EVENT_POISON_AFTER - 1);
    expect(await handle.step()).toBe('more');
    const row = await w.store.table('eventConsumers').get('test:poison');
    expect(row?.poisoned.map((one) => one.seq)).toEqual([1]);
    expect(behind[0]?.['consumer']).toBe('test:poison');
    expect(String(behind[0]?.['why'])).toContain('gave up on notes/note.saved');
    await handle.step();
    expect(heard).toEqual([2]);
    failing = false;
  });

  it('keep gaps (a seq that commits after a later one) and deliver them when they arrive', async () => {
    const w = await world();
    const heard: number[] = [];
    const handle = consumers(w).register({ id: 'test:gaps', kind: 'hub', filter: ['notes/*'], handle: (events) => { heard.push(...events.map((event) => event.seq)); return Promise.resolve(); } });
    await handle.step();
    const one = await emit(w, note(1));
    // seq 2 is taken by a transaction that hasn't committed yet; 3 commits first
    const base = await storedOf(w, one);
    await w.store.table('events').insert({ ...base, id: IDS.event.parse('evt_3'), seq: 3 });
    expect(await handle.step()).toBe('gaps');
    expect(heard).toEqual([1, 3]);
    expect((await w.store.table('eventConsumers').get('test:gaps'))?.gaps.map((gap) => gap.seq)).toEqual([2]);
    await w.store.table('events').insert({ ...base, id: IDS.event.parse('evt_2'), seq: 2 });
    expect(await handle.step()).toBe('idle');
    expect(heard).toEqual([1, 3, 2]);
    expect((await w.store.table('eventConsumers').get('test:gaps'))?.gaps).toEqual([]);
    // a gap that never fills is given up on after two minutes
    await w.store.table('events').insert({ ...base, id: IDS.event.parse('evt_5'), seq: 5 });
    await handle.step();
    w.now += 121_000;
    await handle.step();
    expect((await w.store.table('eventConsumers').get('test:gaps'))?.gaps).toEqual([]);
  });

  it('pause, keeping their cursor, while the handler can\'t take events, and catch up after', async () => {
    const w = await world();
    let connected = false;
    const heard: number[] = [];
    const handle = consumers(w).register({
      id: 'test:paused', kind: 'system', filter: ['notes/*'],
      handle: (events) => { if (!connected) throw new ConsumerPaused('gone'); heard.push(...events.map((event) => event.seq)); return Promise.resolve(); },
    });
    await handle.step();
    await emit(w, note(1));
    expect(await handle.step()).toBe('paused');
    expect((await w.store.table('eventConsumers').get('test:paused'))).toMatchObject({ status: 'paused', cursor: 0, failures: 0 });
    connected = true;
    await handle.step();
    expect(heard).toEqual([1]);
  });

  it('hand a consumer between two hubs on one store by its lease: never both, nothing lost, nothing twice', async () => {
    const store = await openTestStore();
    const a = await world({ store, boot: 'hub_a' });
    const b = await world({ store, boot: 'hub_b' });
    const kv = store.ports.work.store;
    const heard: Array<[string, number]> = [];
    const leaseA = new NamedLeases(kv, 'hub_a', 60_000);
    const leaseB = new NamedLeases(kv, 'hub_b', 60_000);
    const spec = (hub: string) => ({ id: 'test:lease', kind: 'hub' as const, filter: ['notes/*'], handle: (events: readonly EventView[]) => { heard.push(...events.map((event): [string, number] => [hub, event.seq])); return Promise.resolve(); } });
    const onA = consumers(a, { leases: leaseA }).register(spec('a'));
    const onB = consumers(b, { leases: leaseB }).register(spec('b'));
    expect(await onA.step()).toBe('idle');
    expect(await onB.step()).toBe('not-held');
    await emit(a, note(1));
    await emit(b, note(2));
    await onA.step();
    await onB.step();
    // the old hub lets go (an update's handover): the new one goes on from the same cursor
    await onA.stop();
    await emit(a, note(3));
    expect(await onB.step()).toBe('idle');
    expect(heard).toEqual([['a', 1], ['a', 2], ['b', 3]]);
  });

  it('wake on another hub when an event is stored on this one, over the shared channel', async () => {
    const store = await openTestStore();
    const pubsub = memoryPubSub();
    const a = await world({ store, boot: 'hub_a' });
    const b = await world({ store, boot: 'hub_b' });
    const relayA = new BusRelay({ bus: a.bus, pubsub, boot: 'hub_a', events: crossHubEvents(), log: memoryLog().log, flushEvery: 5 });
    const relayB = new BusRelay({ bus: b.bus, pubsub, boot: 'hub_b', events: crossHubEvents(), log: memoryLog().log, flushEvery: 5 });
    relayA.start();
    relayB.start();
    worlds.push({ stop: () => { relayA.stop(); relayB.stop(); return Promise.resolve(); } });
    const heard: number[] = [];
    // hub b drives the consumer; it polls only every few seconds, so only the relayed nudge can wake it in time
    const onB = new EventConsumers({ store, clock: () => b.now, log: memoryLog().log, pollActive: 5_000, pollIdle: 5_000, behind: () => Promise.resolve() });
    worlds.push({ stop: () => onB.stop() });
    onB.register({ id: 'test:cross', kind: 'hub', filter: ['notes/*'], handle: (events) => { heard.push(...events.map((event) => event.seq)); return Promise.resolve(); } });
    relayB.remote.subscribe('event', () => { onB.poke(); });
    onB.start();
    await settle(30);
    await emit(a, note(1));
    for (let tries = 0; tries < 50 && heard.length === 0; tries += 1) await settle(10);
    expect(heard).toEqual([1]);
  });

  it('keep a poke that comes while stepping: an event stored during a step is delivered at once, not after the idle poll', async () => {
    const w = await world();
    const heard: EventView[] = [];
    // polls far apart: only a poke can bring the second event in time
    const all = new EventConsumers({ store: w.store, clock: () => w.now, log: memoryLog().log, pollActive: 60_000, pollIdle: 60_000, behind: () => Promise.resolve() });
    worlds.push({ stop: () => all.stop() });
    w.bus.subscribe('event', (event) => { all.poke(pokedEvent(event)); });
    const handle = all.register({
      id: 'test:poked', kind: 'hub', filter: ['notes/note.saved'],
      // the first event's handler stores the next one: its poke comes while the consumer is stepping
      handle: async (events) => { heard.push(...events); if (heard.length === 1) await emit(w, note(2)); },
    });
    await handle.step();
    await emit(w, note(1));
    all.start();
    for (let tries = 0; tries < 100 && heard.length < 2; tries += 1) await settle(10);
    expect(heard.map((event) => event.seq)).toEqual([1, 2]);
    // read whole: the payload is there, though the page was read without payloads
    expect(heard[1]?.payload).toEqual(note(2));
  });

  it('wake only the consumers that hear a poked event; a poke naming none (a hub that sends no family) wakes all', async () => {
    const w = await world();
    const heard: number[] = [];
    const all = new EventConsumers({ store: w.store, clock: () => w.now, log: memoryLog().log, pollActive: 60_000, pollIdle: 60_000, behind: () => Promise.resolve() });
    worlds.push({ stop: () => all.stop() });
    const hearing = all.register({ id: 'test:hears', kind: 'hub', filter: ['notes/note.saved'], handle: (events) => { heard.push(...events.map((event) => event.seq)); return Promise.resolve(); } });
    const deaf = all.register({ id: 'test:deaf', kind: 'hub', filter: ['notes/other.thing', '*/mail.received'], handle: () => Promise.resolve() });
    await hearing.step();
    await deaf.step();
    all.start();
    await settle(20);
    const stored = await storedOf(w, await emit(w, note(1)));
    const cursor = async (id: string) => (await w.store.table('eventConsumers').get(id))?.cursor;
    all.poke(pokedEvent({ ...stored, family: null }));
    for (let tries = 0; tries < 100 && heard.length === 0; tries += 1) await settle(10);
    expect(heard).toEqual([1]);
    await settle(30);
    // the consumer that doesn't hear it never woke: its cursor waits for its next poll
    expect(await cursor('test:deaf')).toBe(0);
    expect(hears({ filter: ['*/mail.received'] }, { name: QualifiedName.parse('mail/message.got'), family: 'mail.received' })).toBe(true);
    expect(hears({ filter: ['notes/*'] }, { name: QualifiedName.parse('notes/note.saved'), test: true })).toBe(false);
    expect(pokedEvent({ name: stored.name })).toBeUndefined();
    all.poke(pokedEvent({ name: stored.name }));
    for (let tries = 0; tries < 100 && await cursor('test:deaf') === 0; tries += 1) await settle(10);
    expect(await cursor('test:deaf')).toBe(1);
  });

  it('save nothing when a step changed nothing', async () => {
    const w = await world();
    const handle = consumers(w).register({ id: 'test:quiet', kind: 'hub', filter: ['notes/*'], handle: () => Promise.resolve() });
    await handle.step();
    await emit(w, note(1));
    await handle.step();
    const saved = await w.store.table('eventConsumers').get('test:quiet');
    expect(saved?.cursor).toBe(1);
    w.now += 1_000;
    expect(await handle.step()).toBe('idle');
    expect(await w.store.table('eventConsumers').get('test:quiet')).toEqual(saved);
  });

  it('turn behind past an hour of age, telling admins and the owner once, measure lag at most once a minute, and recover', async () => {
    const w = await world();
    const behind: Array<Record<string, unknown>> = [];
    const handle = consumers(w, { behind }).register({ id: 'test:behind', kind: 'hub', filter: ['notes/*'], owner: ANN, handle: () => Promise.resolve() });
    await handle.step();
    for (let n = 1; n <= EVENT_PAGE * 2 + 2; n += 1) await emit(w, note(n));
    const row = async () => w.store.table('eventConsumers').get('test:behind');
    // an hour and a bit later it reads its first page: the next event waiting is older than an hour
    w.now += EVENT_BEHIND_AGE + 1_000;
    expect(await handle.step()).toBe('more');
    expect(await row()).toMatchObject({ status: 'behind', cursor: EVENT_PAGE, lag: EVENT_PAGE + 2 });
    expect(behind).toEqual([expect.objectContaining({ consumer: 'test:behind', kind: 'hub', owner: ANN, lag: EVENT_PAGE + 2 })]);
    // still behind on the next page: measured again (it is behind), not told again
    w.now += 1_000;
    expect(await handle.step()).toBe('more');
    expect(await row()).toMatchObject({ status: 'behind', lag: 2 });
    expect(behind).toHaveLength(1);
    // caught up: running again
    w.now += 1_000;
    expect(await handle.step()).toBe('idle');
    expect(await row()).toMatchObject({ status: 'running', lag: 0, age: 0 });
    // running, its lag waits for the minute: a step within it doesn't measure (the stored lag stays as it was)
    for (let n = 1; n <= EVENT_PAGE * 2 + 5; n += 1) await emit(w, note(n));
    w.now += 1_000;
    expect(await handle.step()).toBe('more');
    expect((await row())?.lag).toBe(0);
    w.now += 60_000;
    expect(await handle.step()).toBe('more');
    expect(await row()).toMatchObject({ status: 'running', lag: 5 });
    expect(behind).toHaveLength(1);
  });
});

describe('audiences, judged when read', () => {
  const scope = (actor: ActorId, admin = false): AccessScope => ({ ...openScope(actor), admin });

  it('let a person see their own events and not another\'s; admins see every one', async () => {
    const w = await world();
    await emit(w, note(1, ANN));
    await emit(w, note(2, BOB));
    const asAnn = await w.service.page({ limit: 10, names: ['notes/note.saved'], viewer: { kind: 'person', scope: scope(ANN), groups: [] } });
    expect(asAnn.events.map((event) => event.seq)).toEqual([1]);
    const asAdmin = await w.service.page({ limit: 10, names: ['notes/note.saved'], viewer: { kind: 'person', scope: scope(BOB, true), groups: [] } });
    expect(asAdmin.events).toHaveLength(2);
  });

  it('follow a chat\'s participants now: someone removed stops seeing it at once', async () => {
    const w = await world({ emits: [decl({ name: 'chat.noted', audience: { chat: 'note' }, subject: undefined })] });
    const chat = SessionId.parse('ses_1');
    const session: Session = {
      id: chat, title: 'c', owner: ANN, agent: QualifiedName.parse('hub/chat'), participants: [{ actor: BOB, role: 'member', notify: 'all', joinedAt: 1 }], systems: 'all', tools: [], context: [],
      status: 'idle', transcript: [], createdAt: 1, updatedAt: 1, archived: false,
    };
    await w.store.table('sessions').put(session);
    const done = await w.service.emit({ system: NOTES }, { name: 'chat.noted', payload: { note: chat, title: 't', owner: ANN } });
    const stored = await storedOf(w, done);
    const asBob = { kind: 'person' as const, scope: scope(BOB), groups: [] };
    expect((await new AudienceJudge(w.store).visible(stored, asBob)).visible).toBe(true);
    await w.store.table('sessions').put({ ...session, participants: [] });
    expect((await new AudienceJudge(w.store).visible(stored, asBob)).visible).toBe(false);
  });

  it('give a listening system its own events, members events, and others\' personal events only when allowed', async () => {
    const w = await world({ emits: [decl(), decl({ name: 'mail.got', sensitivity: 'personal' })] });
    const mine = await storedOf(w, await emit(w, note(1)));
    const personal = await storedOf(w, await w.service.emit({ system: NOTES }, { name: 'mail.got', payload: note(2) }));
    const judge = new AudienceJudge(w.store);
    const other = { kind: 'system' as const, system: SystemName.parse('tasks'), data: false, personal: new Set<string>() };
    expect(await judge.visible(mine, other)).toEqual({ visible: true, for: ANN });
    expect((await judge.visible(personal, other)).visible).toBe(false);
    expect((await judge.visible(personal, { ...other, personal: new Set(['notes/mail.got']) })).visible).toBe(true);
    expect((await judge.visible(personal, { ...other, system: NOTES })).visible).toBe(true);
  });
});

describe('retention', () => {
  it('removes events past their type\'s days (and their index entries), keeps the counts, and tells consumers what they lost', async () => {
    const w = await world();
    const removed: string[] = [];
    const lost: Array<[string, number]> = [];
    const handle = consumers(w).register({ id: 'test:slow', kind: 'hub', filter: ['notes/*'], handle: () => Promise.reject(new Error('slow')) });
    await handle.step();
    await emit(w, note(1));
    await emit(w, note(2));
    await w.service.flush();
    w.now += 31 * 86_400_000;
    await emit(w, note(3));
    const report = await sweepEvents({
      store: w.store, clock: () => w.now, log: memoryLog().log,
      removed: (events) => { removed.push(...events.map((event) => event.id)); return Promise.resolve(); },
      lost: (consumer, n) => { lost.push([consumer.id, n]); return Promise.resolve(); },
    });
    expect(report.events).toBe(2);
    expect(removed).toHaveLength(2);
    expect(lost).toEqual([['test:slow', 2]]);
    expect((await w.store.table('events').find({ where: { name: 'notes/note.saved' }, limit: 10 })).items.map((event) => event.seq)).toEqual([3]);
    expect(await w.store.table('eventCounts').count({ name: 'notes/note.saved' })).toBe(1);
    // an admin's longer retention keeps them
    await w.catalog.update('notes/note.saved', { retentionDays: 400 }, ANN);
    w.now += 60 * 86_400_000;
    expect((await sweepEvents({ store: w.store, clock: () => w.now, log: memoryLog().log })).events).toBe(0);
  });
});
