/**
 * Record events on a real store, through the data service: each save and removal writes its event in the record's own
 * transaction (a rolled-back save leaves neither, a committed one always both), the payload says what changed, the
 * audience is the record's (a person-owned record's stays its owner's once removed), synced types and `events: false`
 * start off, and a call changing more than 50 records of a type folds into one `hub/records.bulk_changed`.
 */
import { ActorId, EVENT_BULK_FOLD, IDS, QualifiedName, SystemName, type EventRecord, type Manifest, type TypeDecl } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { openScope, type AccessScope } from '../access/index.ts';
import { StoreCatalog } from '../catalog/catalog.ts';
import { manifestFor, shop } from '../catalog/fixtures.ts';
import { dataEnv } from '../data/env.ts';
import type { DataAsker } from '../data/index.ts';
import { StoreDataService } from '../data/service.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { AudienceJudge } from './audience.ts';
import { EventCatalog } from './catalog.ts';
import { RecordEvents, recordEventDecls } from './records.ts';
import { EventService } from './service.ts';

const SHOP = SystemName.parse('shop');
const NOTE = QualifiedName.parse('shop/Note');
const PREFS = QualifiedName.parse('shop/Prefs');
const PIN = QualifiedName.parse('shop/Pin');
const ANN = ActorId.parse('act_ann');
const BEN = ActorId.parse('act_ben');

const member = (actor: ActorId): AccessScope => ({ ...openScope(actor), admin: false });

const TYPES: TypeDecl[] = [
  {
    name: 'Note', description: 'A note someone keeps.', display: { label: 'Note', title: 'title' }, methods: [],
    def: { name: 'obj', props: { title: { type: { name: 'text' } }, body: { type: { name: 'text' } }, stars: { type: { name: 'num' } } } },
    records: { shape: 'table', owner: 'shared', search: { text: ['title'], embed: false } },
  },
  {
    name: 'Prefs', description: 'One person keeps their own preferences.', display: { label: 'Preferences', title: 'theme' }, methods: [],
    def: { name: 'obj', props: { theme: { type: { name: 'text' } } } },
    records: { shape: 'table', owner: 'person', search: { text: [], embed: false } },
  },
  {
    name: 'Pin', description: 'A pin on a note.', display: { label: 'Pin', title: 'label' }, methods: [],
    def: { name: 'obj', props: { label: { type: { name: 'text' } }, note: { type: { name: 'optional', generic: { T: { name: 'text' } } } } } },
    records: { shape: 'table', owner: 'shared', search: { text: [], embed: false }, refs: { note: { to: NOTE, onRemove: 'clear' } } },
  },
  {
    name: 'Mail', description: 'A synced mail.', display: { label: 'Mail', title: 'subject' }, methods: [],
    def: {
      name: 'obj', props: {
        subject: { type: { name: 'text' } }, providerId: { type: { name: 'text' } }, account: { type: { name: 'text' } }, accountId: { type: { name: 'text' } },
        syncedAt: { type: { name: 'text' } }, syncing: { type: { name: 'bool' } },
      },
    },
    records: { shape: 'table', owner: 'person', search: { text: [], embed: false } },
  },
  {
    name: 'Quiet', description: 'Says its changes with its own events.', display: { label: 'Quiet' }, methods: [],
    def: { name: 'obj', props: { a: { type: { name: 'text' } } } },
    records: { shape: 'table', owner: 'shared', search: { text: [], embed: false }, events: false },
  },
];

async function world(options: { failAfterEvents?: boolean } = {}) {
  const store = await testStore();
  const log = memoryLog().log;
  const bus = new RecordingBus();
  const types = new StoreCatalog({ store, bus, log, clock: () => 1, describer: { describe: () => Promise.resolve({ problems: [] }) } });
  const base = await manifestFor(shop);
  const manifest: Manifest = { ...base, types: [...base.types, ...TYPES] };
  expect((await types.importManifest(manifest)).refused).toEqual([]);
  let now = 1_000;
  const clock = (): number => now;
  const catalog = new EventCatalog({ store, clock, log, manifest: (system) => types.manifest(system) });
  const service = new EventService({ store, bus, clock, log, catalog, boot: 'hub_a', check: (system, type, value) => types.check(system, type, value) });
  await catalog.syncNative();
  const stored = (await types.typesOf(SHOP)).flatMap((type) => (type.records === undefined ? [] : [{ ...type, records: type.records }]));
  await catalog.declare(SHOP, stored.flatMap(recordEventDecls), 'record');
  const records = new RecordEvents({ service: () => service });
  const failing = {
    write: async (...args: Parameters<RecordEvents['write']>) => {
      const publish = await records.write(...args);
      if (options.failAfterEvents === true) throw new Error('the store failed after the events were written');
      return publish;
    },
  };
  const data = new StoreDataService({
    store, catalog: types, settings: dataEnv.parse(), clock: () => ++now, random: (() => { let n = 0; return () => String(++n).padStart(6, '0'); })(),
    indexer: () => ({ upsert: () => Promise.resolve(), remove: () => Promise.resolve() }),
    search: () => ({ search: () => Promise.resolve([]) }),
    events: () => failing,
  });
  const ann: DataAsker = { actor: ANN, access: member(ANN), system: SHOP };
  const ben: DataAsker = { actor: BEN, access: member(BEN) };
  const log$ = async (): Promise<EventRecord[]> => (await store.table('events').find({ order: [['seq', 'asc']], limit: 500 })).items;
  return { store, bus, catalog, service, data, ann, ben, events: log$ };
}

describe('record events', () => {
  it('are written with each save and removal, saying what changed', async () => {
    const w = await world();
    const saved = await w.data.save({ type: NOTE, value: { title: 'Oslo', body: 'Book it.', stars: 3 } }, w.ann);
    await w.data.save({ type: NOTE, id: saved.id, value: { title: 'Oslo', body: 'Booked.', stars: 4 } }, w.ann);
    await w.data.remove({ type: NOTE, id: saved.id }, w.ann);
    const events = await w.events();
    expect(events.map((event) => event.name)).toEqual(['shop/Note.created', 'shop/Note.updated', 'shop/Note.removed']);
    const [created, updated, removed] = events;
    expect(created).toMatchObject({ system: 'shop', actor: ANN, title: 'Note "Oslo" created', subjectKind: NOTE, subjectId: saved.id, aud: [{ kind: 'record', type: NOTE, id: saved.id }] });
    expect(created?.payload).toMatchObject({ type: NOTE, id: saved.id, version: 1, by: ANN, bySystem: 'shop', changed: [], after: { title: 'Oslo', stars: 3 } });
    expect(updated?.payload).toMatchObject({ version: 2, changed: ['body', 'stars'], before: { body: 'Book it.', stars: 3 }, after: { body: 'Booked.', stars: 4 } });
    expect(updated?.payload?.['before']).toEqual({ body: 'Book it.', stars: 3 });
    expect(removed?.payload).toMatchObject({ version: 3, before: { title: 'Oslo', body: 'Booked.' } });
    // told on the bus only after the commit, once each
    expect(w.bus.of('event').map((event) => event.name)).toEqual(['shop/Note.created', 'shop/Note.updated', 'shop/Note.removed']);
  });

  it('roll back with the save: a failed transaction leaves neither the record nor its event, and tells nobody', async () => {
    const w = await world({ failAfterEvents: true });
    await expect(w.data.save({ type: NOTE, value: { title: 'x', body: 'y', stars: 1 } }, w.ann)).rejects.toThrow('the store failed');
    expect(await w.store.table('records').count()).toBe(0);
    expect(await w.events()).toEqual([]);
    expect(w.bus.of('event')).toEqual([]);
    await w.service.flush();
    expect(await w.store.table('eventCounts').count()).toBe(0);
  });

  it('keep a person-owned record\'s events its owner\'s (and admins\'), also once the record is removed', async () => {
    const w = await world();
    const mine = await w.data.save({ type: PREFS, value: { theme: 'dark' } }, w.ann);
    await w.data.remove({ type: PREFS, id: mine.id }, w.ann);
    const [created, removed] = await w.events();
    expect(removed?.aud).toEqual([{ kind: 'record', type: PREFS, id: mine.id, owner: ANN }]);
    const judge = new AudienceJudge(w.store);
    const as = (actor: ActorId, admin = false) => ({ kind: 'person' as const, scope: { ...openScope(actor), admin }, groups: [] });
    for (const event of [created, removed]) {
      if (event === undefined) throw new Error('missing event');
      expect((await judge.visible(event, as(ANN))).visible).toBe(true);
      expect((await judge.visible(event, as(BEN))).visible).toBe(false);
      expect((await judge.visible(event, as(BEN, true))).visible).toBe(true);
    }
  });

  it('start off for synced types and types marked events: false; on for the rest', async () => {
    const w = await world();
    const enabled = Object.fromEntries((await w.catalog.list(SHOP)).filter((type) => type.origin === 'record').map((type) => [type.name, type.enabled]));
    expect(enabled['shop/Note.created']).toBe(true);
    expect(enabled['shop/Prefs.updated']).toBe(true);
    expect(enabled['shop/Mail.created']).toBe(false);
    expect(enabled['shop/Quiet.removed']).toBe(false);
    // off: the save goes ahead and nothing is stored, only counted
    await w.data.save({ type: QualifiedName.parse('shop/Quiet'), value: { a: 'b' } }, w.ann);
    expect(await w.events()).toEqual([]);
  });

  it(`fold a call changing more than ${String(EVENT_BULK_FOLD)} records of a type into one bulk event`, async () => {
    const w = await world();
    const note = await w.data.save({ type: NOTE, value: { title: 'Board', body: '', stars: 0 } }, w.ann);
    for (let n = 0; n <= EVENT_BULK_FOLD; n += 1) await w.data.save({ type: PIN, value: { label: `pin ${String(n)}`, note: note.id } }, w.ann);
    const before = (await w.events()).length;
    expect(await w.data.remove({ type: NOTE, id: note.id }, w.ann)).toBe(true);
    const after = (await w.events()).slice(before);
    // the pins it cleared: one folded event; the note: its own
    expect(after.map((event) => event.name)).toEqual(['hub/records.bulk_changed', 'shop/Note.removed']);
    expect(after[0]).toMatchObject({ system: 'hub', aud: [{ kind: 'record', type: PIN, id: '-' }] });
    expect(after[0]?.payload).toMatchObject({ type: PIN, created: 0, updated: EVENT_BULK_FOLD + 1, removed: 0, by: ANN });
    // whoever sees the type sees the bulk event
    const bulk = after[0];
    if (bulk === undefined) throw new Error('no bulk event');
    expect((await new AudienceJudge(w.store).visible(bulk, { kind: 'person', scope: member(BEN), groups: [] })).visible).toBe(true);
  });

  it('keep a small call\'s events one per record', async () => {
    const w = await world();
    const note = await w.data.save({ type: NOTE, value: { title: 'Board', body: '', stars: 0 } }, w.ann);
    for (let n = 0; n < 3; n += 1) await w.data.save({ type: PIN, value: { label: `pin ${String(n)}`, note: note.id } }, w.ben);
    const before = (await w.events()).length;
    await w.data.remove({ type: NOTE, id: note.id }, w.ann);
    expect((await w.events()).slice(before).map((event) => event.name)).toEqual(['shop/Pin.updated', 'shop/Pin.updated', 'shop/Pin.updated', 'shop/Note.removed']);
    expect(IDS.event.safeParse((await w.events())[0]?.id).success).toBe(true);
  });
});
