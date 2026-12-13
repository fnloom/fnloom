/**
 * The events admin API on a real store: the log, one event and the tail each keep to what the asker may see now (a
 * matrix of audiences: a person's own, a member's, an admin's, a group member's, and someone who loses access mid
 * stream); admins see a personal event's title but its payload only on purpose, which is audited; switching an event
 * off notes it on its consumers and tells each one once; the catalog, counts, consumers, personal ticks and settings.
 */
import {
  ActorId, EVENTS_HUB_DEFAULT, EventDecl, harnessRegistry, QualifiedName, SessionId, SystemName, type EventRecord, type Manifest, type Session,
} from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { openScope, type AccessScope } from '../access/index.ts';
import { openTestStore } from '../store/fixtures.ts';
import { memoryLog, RecordingBus } from '../testing.ts';
import { EventsAdmin } from './admin.ts';
import { EventCatalog } from './catalog.ts';
import { EventConsumers } from './consumers.ts';
import { EventService, type EmitDone } from './service.ts';

const r = harnessRegistry();
const ANN = ActorId.parse('act_ann');
const BOB = ActorId.parse('act_bob');
const CAT = ActorId.parse('act_cat');
const ADMIN = ActorId.parse('act_admin');
const TEAM = ActorId.parse('act_team');
const NOTES = SystemName.parse('notes');
const CHAT = SessionId.parse('ses_trip');

const payload = r.obj({ note: r.text(), title: r.text(), owner: r.text() }).toJSON();
const decl = (over: Partial<EventDecl>): EventDecl => EventDecl.parse({
  name: 'note.saved', description: 'A note was saved.', title: 'Note {{title}}', payload, audience: { person: 'owner' }, sample: { note: 'n', title: 't', owner: 'act_ann' }, ...over,
});
const DECLS = [
  decl({}),
  decl({ name: 'mail.got', title: 'Mail {{title}}', sensitivity: 'personal' }),
  decl({ name: 'note.public', audience: 'members' }),
  decl({ name: 'note.team', audience: { people: 'owner' } }),
  decl({ name: 'chat.noted', audience: { chat: 'note' } }),
  decl({ name: 'note.secret', audience: 'admins' }),
];

async function world() {
  const store = await openTestStore();
  const bus = new RecordingBus();
  const log = memoryLog().log;
  let now = Date.parse('2026-12-12T10:00:00Z');
  const clock = (): number => now;
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a contract with only what the catalog reads
  const manifest = {
    name: NOTES, version: '1', description: '', hash: 'h', types: [], settings: [], attachments: [], kinds: [], fns: [], context: [], hooks: [], mentions: [], sectioners: [], actions: [],
    events: [], resources: false, config: { name: 'obj', props: {} }, requires: [], emits: DECLS,
  } as unknown as Manifest;
  const consumers = new EventConsumers({ store, clock, log, behind: () => Promise.resolve() });
  const catalog = new EventCatalog({
    store, clock, log, manifest: (system) => Promise.resolve(system === NOTES ? manifest : undefined),
    changed: (change) => { if (change.setting === 'enabled') void consumers.switched(change.event, undefined, change.to === 'true'); },
  });
  const service = new EventService({ store, bus, clock, log, catalog, boot: 'hub_a' });
  await catalog.syncNative();
  await catalog.syncSystem(NOTES);
  // who is in the team now, and who is an admin
  const groups = new Map<ActorId, ActorId[]>([[CAT, [TEAM]]]);
  for (const [user, list] of groups) for (const group of list) await store.table('memberships').put({ user, group, addedBy: ADMIN, addedAt: 1 });
  const scope = (actor: ActorId): Promise<AccessScope> => Promise.resolve({ ...openScope(actor), admin: actor === ADMIN });
  const admin = new EventsAdmin({ store, clock, catalog, scope, bus });
  const emit = async (name: string, owner: string, title = 'x', note = 'n1'): Promise<EventRecord> => {
    const done: EmitDone = await service.emit({ system: NOTES }, { name, payload: { note, title, owner } });
    if (done.id === undefined) throw new Error(`not stored: ${done.why ?? ''} ${done.problem ?? ''}`);
    const record = await store.table('events').get(done.id);
    if (record === undefined) throw new Error('missing');
    return record;
  };
  return { store, bus, catalog, service, consumers, admin, emit, tick: (ms: number) => { now += ms; } };
}

const asker = (id: ActorId) => ({ id, role: id === ADMIN ? 'admin' : 'member' });

describe('who sees what', () => {
  it('keeps the log, one event and the tail to each person\'s audience: own, members, admins, a group\'s members', async () => {
    const w = await world();
    const own = await w.emit('notes/note.saved', ANN, 'Ann\'s');
    const everyone = await w.emit('notes/note.public', BOB, 'For all');
    const team = await w.emit('notes/note.team', TEAM, 'Team');
    const secret = await w.emit('notes/note.secret', ANN, 'Admins');
    const titles = async (who: ActorId): Promise<string[]> => (await w.admin.log({}, asker(who))).items.map((item) => item.title).sort();
    expect(await titles(ANN)).toEqual(['Note Ann\'s', 'Note For all']);
    expect(await titles(BOB)).toEqual(['Note For all']);
    expect(await titles(CAT)).toEqual(['Note For all', 'Note Team']);
    expect(await titles(ADMIN)).toEqual(['Note Admins', 'Note Ann\'s', 'Note For all', 'Note Team']);
    // one event: 404 for whoever may not see it
    await expect(w.admin.get(own.id, false, asker(BOB))).rejects.toMatchObject({ status: 404 });
    expect((await w.admin.get(own.id, false, asker(ANN))).event.payload).toMatchObject({ title: 'Ann\'s' });
    // the tail sends each event only to those listening who may see it
    expect((await w.admin.tailFor(own, [ANN, BOB, CAT, ADMIN])).map((one) => one.user)).toEqual([ANN, ADMIN]);
    expect((await w.admin.tailFor(everyone, [ANN, BOB])).map((one) => one.user)).toEqual([ANN, BOB]);
    expect((await w.admin.tailFor(team, [ANN, BOB, CAT])).map((one) => one.user)).toEqual([CAT]);
    expect((await w.admin.tailFor(secret, [ANN, BOB, CAT])).map((one) => one.user)).toEqual([]);
    // the tail never carries a payload
    expect((await w.admin.tailFor(own, [ANN]))[0]?.item).not.toHaveProperty('payload');
  });

  it('stops showing a chat\'s events to someone removed from it, from that moment (the log and the tail)', async () => {
    const w = await world();
    const session: Session = {
      id: CHAT, title: 'Trip', owner: ANN, agent: QualifiedName.parse('hub/chat'), participants: [{ actor: BOB, role: 'member', notify: 'all', joinedAt: 1 }], systems: 'all', tools: [], context: [],
      status: 'idle', transcript: [], createdAt: 1, updatedAt: 1, archived: false,
    };
    await w.store.table('sessions').put(session);
    const noted = await w.emit('notes/chat.noted', ANN, 'In the chat', CHAT);
    expect((await w.admin.log({}, asker(BOB))).items.map((item) => item.id)).toEqual([noted.id]);
    expect((await w.admin.tailFor(noted, [BOB])).length).toBe(1);
    await w.store.table('sessions').put({ ...session, participants: [] });
    expect((await w.admin.log({}, asker(BOB))).items).toEqual([]);
    expect(await w.admin.tailFor(noted, [BOB])).toEqual([]);
    await expect(w.admin.get(noted.id, false, asker(BOB))).rejects.toMatchObject({ status: 404 });
  });

  it('shows an admin someone\'s personal event by title, its payload only on purpose, and records that', async () => {
    const w = await world();
    const mail = await w.emit('notes/mail.got', ANN, 'From the bank');
    const listed = (await w.admin.log({}, asker(ADMIN))).items[0];
    expect(listed).toMatchObject({ title: 'Mail From the bank', withheld: true });
    const closed = await w.admin.get(mail.id, false, asker(ADMIN));
    expect(closed).toMatchObject({ withheld: true });
    expect(closed.event.payload).toBeUndefined();
    expect(w.bus.of('admin.action')).toEqual([]);
    const opened = await w.admin.get(mail.id, true, asker(ADMIN));
    expect(opened.withheld).toBeUndefined();
    expect(opened.event.payload).toMatchObject({ title: 'From the bank' });
    expect(w.bus.of('admin.action')).toEqual([{ by: ADMIN, endpoint: 'eventGet.details', read: true }]);
    // its own person sees it in full, and nothing is recorded
    expect((await w.admin.get(mail.id, false, asker(ANN))).event.payload).toMatchObject({ title: 'From the bank' });
    expect(w.bus.of('admin.action')).toHaveLength(1);
  });

  it('pages the log newest first, by names, patterns and words, and links what an event caused', async () => {
    const w = await world();
    const first = await w.emit('notes/note.public', ANN, 'one');
    for (let n = 0; n < 4; n += 1) await w.emit('notes/note.public', ANN, `n${String(n)}`);
    const caused = await w.service.emit({ system: NOTES }, { name: 'note.public', payload: { note: 'n', title: 'reaction', owner: ANN }, cause: first.id });
    const page = await w.admin.log({ limit: 2 }, asker(ANN));
    expect(page.items.map((item) => item.title)).toEqual(['Note reaction', 'Note n3']);
    const next = await w.admin.log({ limit: 10, ...(page.next === undefined ? {} : { before: page.next }) }, asker(ANN));
    expect(next.items.map((item) => item.title)).toEqual(['Note n2', 'Note n1', 'Note n0', 'Note one']);
    expect(next.next).toBeUndefined();
    expect((await w.admin.log({ events: ['*/note.public'], text: 'N2' }, asker(ANN))).items.map((item) => item.title)).toEqual(['Note n2']);
    expect((await w.admin.log({ events: ['notes/note.saved'] }, asker(ANN))).items).toEqual([]);
    const detail = await w.admin.get(first.id, false, asker(ANN));
    expect(detail.caused.map((item) => item.id)).toEqual([caused.id]);
    expect((await w.admin.get(caused.id ?? first.id, false, asker(ANN))).cause?.id).toBe(first.id);
  });
});

describe('the admin switches', () => {
  it('turning an event off pauses its listeners and tells each once; on again clears it', async () => {
    const w = await world();
    const switched: Array<[string, boolean]> = [];
    const handle = w.consumers.register({ id: 'triggers', kind: 'triggers', filter: ['notes/note.public', 'hub/*'], handle: () => Promise.resolve(), switched: (name, enabled) => { switched.push([name, enabled]); } });
    await handle.step();
    w.consumers.register({ id: 'system:other', kind: 'system', filter: ['tasks/*'], handle: () => Promise.resolve() });
    await w.admin.setSettings(QualifiedName.parse('notes/note.public'), { enabled: false }, ADMIN);
    // the same switch again changes nothing and tells nobody
    await w.admin.setSettings(QualifiedName.parse('notes/note.public'), { enabled: false }, ADMIN);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(switched).toEqual([['notes/note.public', false]]);
    expect((await w.store.table('eventConsumers').get('triggers'))?.off).toEqual(['notes/note.public']);
    // off: nothing stored, so nothing reaches the listener
    expect((await w.service.emit({ system: NOTES }, { name: 'note.public', payload: { note: 'n', title: 't', owner: ANN } })).why).toBe('off');
    await w.admin.setSettings(QualifiedName.parse('notes/note.public'), { enabled: true }, ADMIN);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(switched).toEqual([['notes/note.public', false], ['notes/note.public', true]]);
    expect((await w.store.table('eventConsumers').get('triggers'))?.off).toBeUndefined();
    await expect(w.admin.setSettings(QualifiedName.parse('notes/none'), { enabled: false }, ADMIN)).rejects.toMatchObject({ status: 404 });
  });

  it('lists the catalog with counts and listeners, turns a system\'s events off by origin, and sums counts', async () => {
    const w = await world();
    w.consumers.register({ id: 'triggers', kind: 'triggers', filter: ['*/note.public'], handle: () => Promise.resolve() });
    await w.consumers.get('triggers')?.step();
    await w.emit('notes/note.public', ANN);
    await w.emit('notes/note.public', ANN);
    await w.service.flush();
    const rows = await w.admin.catalog({ system: NOTES });
    expect(rows.map((row) => row.name)).toEqual(['notes/chat.noted', 'notes/mail.got', 'notes/note.public', 'notes/note.saved', 'notes/note.secret', 'notes/note.team']);
    expect(rows.find((row) => row.name === 'notes/note.public')).toMatchObject({ count: 2, dropped: 0, heardBy: ['triggers'] });
    expect(await w.admin.setSystem({ system: NOTES, enabled: false, origin: 'declared' }, ADMIN)).toBe(6);
    expect(await w.admin.setSystem({ system: NOTES, enabled: false }, ADMIN)).toBe(0);
    expect((await w.admin.counts({ names: [QualifiedName.parse('notes/note.public')], from: 0, to: Date.parse('2027-01-01T00:00:00Z'), hourly: true })))
      .toEqual({ counts: [{ name: 'notes/note.public', count: 2, dropped: 0 }], hours: [{ hour: '2026-12-12T10', count: 2, dropped: 0 }] });
  });

  it('lets a person build only on the types they may listen to', async () => {
    const w = await world();
    await w.catalog.update(QualifiedName.parse('notes/note.team'), { listeners: [TEAM] }, ADMIN);
    await w.catalog.update(QualifiedName.parse('notes/note.saved'), { enabled: false }, ADMIN);
    const names = async (who: ActorId): Promise<string[]> => (await w.admin.types({ system: NOTES }, asker(who))).map((type) => type.name);
    expect(await names(ANN)).toEqual(['notes/chat.noted', 'notes/mail.got', 'notes/note.public']);
    expect(await names(CAT)).toEqual(['notes/chat.noted', 'notes/mail.got', 'notes/note.public', 'notes/note.team']);
    expect(await names(ADMIN)).toEqual(['notes/chat.noted', 'notes/mail.got', 'notes/note.public', 'notes/note.secret', 'notes/note.team']);
  });

  it('ticks only personal events for a listening system, and keeps the hub\'s events settings', async () => {
    const w = await world();
    w.consumers.register({ id: 'system:tasks', kind: 'system', filter: ['notes/*'], handle: () => Promise.resolve() });
    await w.consumers.get('system:tasks')?.step();
    expect((await w.admin.setPersonal('system:tasks', [QualifiedName.parse('notes/mail.got')], ADMIN)).personal).toEqual(['notes/mail.got']);
    await expect(w.admin.setPersonal('system:tasks', [QualifiedName.parse('notes/note.saved')], ADMIN)).rejects.toMatchObject({ code: 'NOT_PERSONAL' });
    await expect(w.admin.setPersonal('triggers', [], ADMIN)).rejects.toMatchObject({ status: 404 });
    expect(w.bus.of('admin.action')).toEqual([{ by: ADMIN, endpoint: 'setConsumerPersonal', read: false }]);
    expect((await w.admin.consumers()).map((row) => row.id)).toEqual(['system:tasks']);
    expect((await w.admin.settings()).value).toEqual(EVENTS_HUB_DEFAULT);
    const set = await w.admin.setHubSettings({ ...EVENTS_HUB_DEFAULT, maxDepth: 2, pauseTriggers: true }, ADMIN);
    expect(set).toMatchObject({ value: { maxDepth: 2, pauseTriggers: true }, setBy: ADMIN });
    expect((await w.admin.settings()).value.maxDepth).toBe(2);
  });
});
