/**
 * The hub's end of the trigger engine on a real store: the `triggers` consumer names, for each event, the triggers
 * whose owner may see it now (someone taken out of a chat stops hearing its events at once), says which of them the
 * event's type changed under (stale), and pushes batches to the connected triggers system with what it decided; a run
 * a trigger started carries its cause, so an event the run (or a run below it, in the same turn) causes is stamped
 * with the chain's depth and the trigger.
 */
import { ActorId, EVENTS_HUB_DEFAULT, EventDecl, type EventsHubSettings, harnessRegistry, IDS, QualifiedName, RunId, SessionId, SystemName, type EventRecord, type HubEventsBatch, type Manifest, type Session } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { openScope, type AccessScope } from '../access/index.ts';
import type { NotificationInput } from '../chat/index.ts';
import { openTestStore } from '../store/fixtures.ts';
import type { HubStore } from '../store/index.ts';
import { memoryLog, RecordingBus } from '../testing.ts';
import { AudienceJudge } from './audience.ts';
import { EventCatalog } from './catalog.ts';
import { EventConsumers } from './consumers.ts';
import { EventService } from './service.ts';
import { runCauseOf, TriggerListeners, type ListeningTrigger } from './triggers.ts';

const r = harnessRegistry();
const ANN = ActorId.parse('act_ann');
const BOB = ActorId.parse('act_bob');
const NOTES = SystemName.parse('notes');
const CHAT = SessionId.parse('ses_1');
const TRIGGER = QualifiedName.parse('triggers/note_alert');

const chatDecl = EventDecl.parse({
  name: 'chat.noted', description: 'A note in a chat.', title: 'Noted {{title}}',
  payload: r.obj({ chat: r.text(), title: r.text() }).toJSON(), audience: { chat: 'chat' }, sample: { chat: 'ses_1', title: 'Hi' },
});

function manifestWith(emits: EventDecl[]): Manifest {
  return {
    name: NOTES, version: '1', description: '', hash: 'h', types: [], settings: [], attachments: [], kinds: [], fns: [], context: [], hooks: [], mentions: [], sectioners: [], actions: [],
    events: [], resources: false, config: { name: 'obj', props: {} }, requires: [], emits,
  };
}

const session = (participants: ActorId[]): Session => ({
  id: CHAT, title: 'c', owner: ANN, agent: QualifiedName.parse('hub/chat'), participants: participants.map((actor) => ({ actor, role: 'member' as const, notify: 'all' as const, joinedAt: 1 })),
  systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 1, updatedAt: 1, archived: false,
});

const scope = (actor: ActorId): AccessScope => ({ ...openScope(actor), admin: false });

const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

async function world(triggers: ListeningTrigger[], manifest = manifestWith([chatDecl])) {
  const knobs: { settings: EventsHubSettings; told: NotificationInput[] } = { settings: EVENTS_HUB_DEFAULT, told: [] };
  const store: HubStore = await openTestStore();
  const log = memoryLog().log;
  const state = { manifest };
  const catalog = new EventCatalog({ store, clock: () => Date.parse('2026-12-12T10:00:00Z'), log, manifest: (system) => Promise.resolve(system === NOTES ? state.manifest : undefined) });
  const service = new EventService({ store, bus: new RecordingBus(), clock: () => Date.parse('2026-12-12T10:00:00Z'), log, catalog, boot: 'hub_a', runCause: (run) => runCauseOf(store, run) });
  await catalog.syncNative();
  await catalog.syncSystem(NOTES);
  const consumers = new EventConsumers({ store, clock: () => Date.now(), log, behind: () => Promise.resolve() });
  const pushed: HubEventsBatch[] = [];
  const connection = { role: 'instance', peer: { call: (endpoint: string, body: HubEventsBatch) => { if (endpoint === 'hubEvents') pushed.push(body); return Promise.resolve({}); } } };
  let connected = true;
  const listeners = new TriggerListeners({
    store: () => store, events: () => catalog, consumers: () => consumers, log,
    links: () => ({ connections: () => (connected ? [connection] : []) }) as never, // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a stand-in with only what the code under test reads
    owner: () => Promise.resolve(undefined), scope: (actor) => Promise.resolve(scope(actor)), settings: () => Promise.resolve(knobs.settings), notify: (input) => { knobs.told.push(input); return Promise.resolve(); },
    read: () => Promise.resolve(triggers),
  });
  await listeners.refresh();
  stops.push(() => listeners.stop());
  return { store, catalog, service, consumers, listeners, pushed, state, knobs, disconnect: () => { connected = false; } };
}

const noted = async (w: Awaited<ReturnType<typeof world>>, title: string): Promise<EventRecord> => {
  const done = await w.service.emit({ system: NOTES }, { name: 'chat.noted', payload: { chat: CHAT, title } });
  const record = done.id === undefined ? undefined : await w.store.table('events').get(done.id);
  if (record === undefined) throw new Error(`not stored: ${done.why ?? ''} ${done.problem ?? ''}`);
  return record;
};

describe('the triggers consumer', () => {
  it('names the triggers whose owner may see the event now: one taken out of the chat stops hearing it at once', async () => {
    const w = await world([{ fn: TRIGGER, owner: BOB, patterns: ['notes/chat.noted'], tests: false, types: {} }]);
    await w.store.table('sessions').put(session([BOB]));
    const first = await noted(w, 'one');
    expect(await w.listeners.deliveryOf(first, new AudienceJudge(w.store))).toEqual({ event: first.id, triggers: [TRIGGER] });
    await w.store.table('sessions').put(session([]));
    const second = await noted(w, 'two');
    expect(await w.listeners.deliveryOf(second, new AudienceJudge(w.store))).toBeUndefined();
    expect(await w.listeners.deliveryOf(first, new AudienceJudge(w.store))).toBeUndefined();
  });

  it('pushes each batch with the triggers it is for, and pauses (keeping its cursor) while the system is away', async () => {
    const w = await world([
      { fn: TRIGGER, owner: BOB, patterns: ['notes/chat.noted'], tests: false, types: {} },
      { fn: QualifiedName.parse('triggers/anns'), owner: ANN, patterns: ['*/chat.noted'], tests: false, types: {} },
    ]);
    await w.store.table('sessions').put(session([BOB]));
    const consumer = w.consumers.get('triggers');
    if (consumer === undefined) throw new Error('no triggers consumer');
    await consumer.step();
    const event = await noted(w, 'one');
    await consumer.step();
    expect(w.pushed).toHaveLength(1);
    expect(w.pushed[0]?.consumer).toBe('triggers');
    expect(w.pushed[0]?.events.map((view) => view.id)).toEqual([event.id]);
    expect(w.pushed[0]?.triggers).toEqual([{ event: event.id, triggers: [TRIGGER, QualifiedName.parse('triggers/anns')] }]);
    w.disconnect();
    await noted(w, 'two');
    expect(await consumer.step()).toBe('paused');
    expect(w.pushed).toHaveLength(1);
  });

  it('says a trigger is stale when the catalog marked the type changed since its programs were checked', async () => {
    const w = await world([]);
    const hash = (await w.catalog.get(QualifiedName.parse('notes/chat.noted')))?.record.typeHash ?? '';
    await w.store.table('sessions').put(session([BOB]));
    // the system's update narrows the payload: `title` becomes a number, which the old programs no longer fit
    w.state.manifest = manifestWith([EventDecl.parse({ ...chatDecl, payload: r.obj({ chat: r.text(), title: r.num() }).toJSON(), sample: { chat: 'ses_1', title: 1 } })]);
    await w.catalog.syncSystem(NOTES, true);
    expect((await w.catalog.get(QualifiedName.parse('notes/chat.noted')))?.record.status).toBe('changed');
    const listeners = new TriggerListeners({
      store: () => w.store, events: () => w.catalog, consumers: () => w.consumers, log: memoryLog().log, links: () => ({ connections: () => [] }),
      owner: () => Promise.resolve(undefined), scope: (actor) => Promise.resolve(scope(actor)), settings: () => Promise.resolve(w.knobs.settings), notify: (input) => { w.knobs.told.push(input); return Promise.resolve(); },
      read: () => Promise.resolve([{ fn: TRIGGER, owner: BOB, patterns: ['notes/chat.noted'], tests: false, types: { 'notes/chat.noted': hash } }]),
    });
    await listeners.refresh();
    stops.push(() => listeners.stop());
    const done = await w.service.emit({ system: NOTES }, { name: 'chat.noted', payload: { chat: CHAT, title: 3 } });
    const record = await w.store.table('events').get(done.id ?? ('evt_none'));
    if (record === undefined) throw new Error('not stored');
    expect(await listeners.deliveryOf(record, new AudienceJudge(w.store))).toEqual({ event: record.id, triggers: [TRIGGER], stale: [TRIGGER] });
  });
});

describe('the admin\'s switches', () => {
  it('deliver nothing while every trigger is paused, only admins\' triggers when only admins may make them, and tell owners when an event goes off', async () => {
    const w = await world([{ fn: TRIGGER, owner: BOB, patterns: ['notes/chat.noted'], tests: false, types: {} }]);
    await w.store.table('sessions').put(session([BOB]));
    const event = await noted(w, 'one');
    w.knobs.settings = { ...EVENTS_HUB_DEFAULT, pauseTriggers: true };
    expect(await w.listeners.deliveryOf(event, new AudienceJudge(w.store))).toBeUndefined();
    w.knobs.settings = { ...EVENTS_HUB_DEFAULT, triggers: { who: 'admins' } };
    expect(await w.listeners.deliveryOf(event, new AudienceJudge(w.store))).toBeUndefined();
    w.knobs.settings = EVENTS_HUB_DEFAULT;
    expect(await w.listeners.deliveryOf(event, new AudienceJudge(w.store))).toMatchObject({ triggers: [TRIGGER] });
    await w.listeners.switched(QualifiedName.parse('notes/chat.noted'), false);
    expect(w.knobs.told).toEqual([expect.objectContaining({ user: BOB, title: `${TRIGGER} no longer hears notes/chat.noted` })]);
  });
});

describe('a trigger run\'s cause', () => {
  it('is its turn\'s, or a turn above it (a subagent\'s), so every run below a trigger\'s run carries it', async () => {
    const cause = { event: IDS.event.parse('evt_cause'), trigger: TRIGGER, depth: 2 };
    const rows: Record<string, Record<string, unknown>> = {
      runs: { run_child: { id: 'run_child', turn: 'trn_sub' }, run_other: { id: 'run_other', turn: 'trn_plain' } },
      turns: { trn_sub: { id: 'trn_sub', parentTurn: 'trn_root' }, trn_root: { id: 'trn_root', cause }, trn_plain: { id: 'trn_plain' } },
    };
    const store = { table: (name: string) => ({ get: (id: string) => Promise.resolve(rows[name]?.[id]) }) } as unknown as HubStore; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a stand-in with only what the code under test reads
    expect(await runCauseOf(store, RunId.parse('run_child'))).toEqual({ event: cause.event, depth: 2, trigger: TRIGGER });
    expect(await runCauseOf(store, RunId.parse('run_other'))).toBeUndefined();
  });

  it('stamps what the run causes with the chain\'s next depth and the trigger', async () => {
    const w = await world([]);
    const first = await noted(w, 'cause');
    const run = RunId.parse('run_root');
    const service = new EventService({
      store: w.store, bus: new RecordingBus(), clock: () => Date.now(), log: memoryLog().log, catalog: w.catalog, boot: 'hub_b',
      runCause: (asked) => Promise.resolve(asked === run ? { event: first.id, depth: first.depth, trigger: TRIGGER } : undefined),
    });
    const done = await service.emit({ system: NOTES, run }, { name: 'chat.noted', payload: { chat: CHAT, title: 'effect' } });
    expect(await w.store.table('events').get(done.id ?? ('evt_none'))).toMatchObject({ cause: first.id, depth: 1, causeTrigger: TRIGGER });
  });
});
