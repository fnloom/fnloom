/**
 * Events in the hub's index on a real store, through the real indexer and search (events plan §14, piece 7): every
 * event's text is found by words; only types that declare `search.embed` (and that the admin leaves embedded) get
 * vectors, in the background lane; a personal event never reaches a cloud embedder unless the admin allows it (judged
 * as it is stored, and again by the indexer's screen when one connects later); retention takes the text and vectors
 * with the events; a search keeps to what the asker may see; and a chat query still goes first while a backlog of
 * events is being embedded.
 */
import {
  ActorId, EventDecl, eventIndexKey, harnessRegistry, QualifiedName, SystemName,
  type EmbedInput, type EventRecord, type JsonObject, type Manifest,
} from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { openScope } from '../access/index.ts';
import { FixtureCatalog } from '../chat/testing.ts';
import type { ResourceRouter } from '../link/index.ts';
import { EmbedBatcher, type EmbedLane } from '../index/batch.ts';
import type { Embedder, Embedders } from '../index/index.ts';
import { StoreIndexer } from '../index/indexer.ts';
import { EmbedPool, type PoolMember } from '../index/pool.ts';
import { IndexSearch } from '../index/search.ts';
import { Sectioning } from '../index/sectioning.ts';
import { HybridSearch } from '../store/hybrid.ts';
import { openTestStore } from '../store/fixtures.ts';
import { memoryLog, RecordingBus } from '../testing.ts';
import type { EventViewer } from './audience.ts';
import { EventCatalog } from './catalog.ts';
import { sweepEvents } from './retention.ts';
import { EventIndex, eventText, isLocalEmbedder, nameWords } from './search.ts';
import { EventService } from './service.ts';

const r = harnessRegistry();
const ANN = ActorId.parse('act_ann');
const BOB = ActorId.parse('act_bob');
const ADMIN = ActorId.parse('act_admin');
const NOTES = SystemName.parse('notes');
const CLOUD = QualifiedName.parse('openai/text-embedding-3-small');
const LOCAL = QualifiedName.parse('ollama/embeddinggemma:latest');
const DAY = 86_400_000;

const decls = [
  // embedded, for everyone who sees the system
  EventDecl.parse({
    name: 'note.saved', description: 'A note was saved.', title: 'Note {{title}} saved', payload: r.obj({ note: r.text(), title: r.text(), body: r.text() }).toJSON(),
    audience: 'members', subject: { kind: 'resource', field: 'note' }, search: { text: ['body'], embed: true }, sample: { note: 'n1', title: 'Hi', body: 'b' },
  }),
  // words only
  EventDecl.parse({
    name: 'note.viewed', description: 'A note was opened.', title: 'Note {{title}} opened', payload: r.obj({ note: r.text(), title: r.text() }).toJSON(),
    audience: 'members', subject: { kind: 'resource', field: 'note' }, sample: { note: 'n1', title: 'Hi' },
  }),
  // one person's own mail: personal, embedded where allowed
  EventDecl.parse({
    name: 'mail.received', description: 'A mail arrived.', title: 'Mail from {{from}}: {{subject}}', payload: r.obj({ owner: r.text(), from: r.text(), subject: r.text() }).toJSON(),
    audience: { person: 'owner' }, sensitivity: 'personal', untrusted: ['from', 'subject'], search: { text: [], embed: true }, sample: { owner: 'act_ann', from: 'x', subject: 'y' },
  }),
];
const manifest: Manifest = {
  name: NOTES, version: '1', description: '', hash: 'h', types: [], settings: [], attachments: [], kinds: [], fns: [], context: [], hooks: [], mentions: [], sectioners: [], actions: [],
  events: [], resources: false, config: { name: 'obj', props: {} }, requires: [], emits: decls,
};

/** Three dimensions: how much a text is about launches, about mail, and a constant. */
function wordVector(text: string): number[] {
  const words = text.toLowerCase().split(/\W+/);
  return [words.filter((w) => w === 'launch').length, words.filter((w) => w === 'mail' || w === 'invoice').length, 0.1];
}

/** An embedder that records what it embedded and in which lane. */
class RecordingEmbedder implements Embedder {
  readonly maxInput = 1_000;
  readonly dimensions = 3;
  readonly texts: string[] = [];
  readonly lanes: EmbedLane[] = [];
  readonly name: QualifiedName;
  constructor(name: QualifiedName) { this.name = name; }
  embed(inputs: readonly EmbedInput[], lane: EmbedLane = 'background'): Promise<number[][]> {
    for (const input of inputs) { if (typeof input === 'string') this.texts.push(input); this.lanes.push(lane); }
    return Promise.resolve(inputs.map((input) => wordVector(typeof input === 'string' ? input : '')));
  }
}

/** One embedder as both document and query embedder, or none, as a test sets it. */
class OneEmbedder implements Embedders {
  current: Embedder | undefined;
  get(name: QualifiedName): Embedder | undefined { return this.current?.name === name ? this.current : undefined; }
  active(): { document: Embedder; query: Embedder } | undefined { return this.current === undefined ? undefined : { document: this.current, query: this.current }; }
  serving() { return { document: this.current?.name ?? CLOUD, query: this.current?.name ?? CLOUD }; }
  images(): undefined { return undefined; }
  onChange(): () => void { return () => undefined; }
}

const NO_RESOURCES: ResourceRouter = {
  roots: () => [], route: () => undefined, refresh: () => Promise.resolve(), stat: () => Promise.resolve(undefined), list: () => Promise.resolve({ items: [] }), changed: () => undefined,
  read: (uri) => Promise.reject(new Error(`no resource ${uri}`)), text: (uri) => Promise.reject(new Error(`no resource ${uri}`)),
  sections: (_sectioner, uri) => Promise.reject(new Error(`no resource ${uri}`)),
};

const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

async function world(options: { embedder?: Embedder | undefined; cloudPersonal?: boolean } = {}) {
  const store = await openTestStore();
  const log = memoryLog().log;
  const state = { now: Date.parse('2026-12-12T10:00:00Z'), settings: { embedPersonalInCloud: options.cloudPersonal ?? false } };
  const catalog = new EventCatalog({ store, clock: () => state.now, log, manifest: (system) => Promise.resolve(system === NOTES ? manifest : undefined) });
  const service = new EventService({ store, bus: new RecordingBus(), clock: () => state.now, log, catalog, boot: 'hub_a' });
  await catalog.syncSystem(NOTES);
  const embedders = new OneEmbedder();
  embedders.current = options.embedder;
  const batcher = new EmbedBatcher({ embedders, log, size: 8, wait: 1, poll: 2, concurrency: { chat: 2, 'chat-work': 2, background: 1 } });
  stops.push(() => batcher.stop());
  const fixture = new FixtureCatalog();
  const indexer = new StoreIndexer({
    store, bus: new RecordingBus(), log, clock: () => state.now, catalog: fixture, embedders, batcher, router: NO_RESOURCES,
    sectioning: new Sectioning({ store, catalog: fixture, router: NO_RESOURCES }), document: embedders.serving().document, maxText: 2_000, maxCrawl: 10, chunk: 8, retry: { first: 20, most: 80 },
  });
  const hybrid = new HybridSearch({ vectors: store.vectors, text: store.text }, { FNLOOM_SEARCH_RRF_K: 60, FNLOOM_SEARCH_DEPTH: 4 });
  const search = new IndexSearch({ store, hybrid, embedders, batcher, log, document: embedders.serving().document, overfetch: 3, embedWait: 500 });
  const index = new EventIndex({ store, log, catalog, indexer: () => indexer, search: () => search, embedders: () => embedders, settings: () => Promise.resolve(state.settings) });
  indexer.screenWith(index.screen);
  service.onStored((record) => { index.stored(record); });
  /** Emit, index and embed what is waiting. */
  const emit = async (name: string, payload: JsonObject): Promise<EventRecord> => {
    const done = await service.emit({ system: NOTES }, { name, payload });
    if (done.id === undefined) throw new Error(`not stored: ${done.why ?? ''} ${done.problem ?? ''}`);
    const record = await store.table('events').get(done.id);
    if (record === undefined) throw new Error('not stored');
    return record;
  };
  const settle = async (): Promise<void> => { await index.flush(); await indexer.backfill(); await indexer.idle(); };
  /** The event keys with a vector under the embedder in use. */
  const vectorKeys = async (): Promise<string[]> => {
    const name = embedders.current?.name ?? CLOUD;
    return (await store.vectors.nearest(name, [1, 1, 0.1], 1_000)).map((hit) => hit.key).sort();
  };
  return { store, catalog, service, embedders, indexer, index, state, emit, settle, vectorKeys };
}

const person = (actor: ActorId, admin = false): EventViewer => ({ kind: 'person', scope: { ...openScope(actor), admin }, groups: [] });

describe('event text', () => {
  it('is the title, the name\'s words and the declared search fields; local embedders are ollama\'s', () => {
    const record = { title: 'Note Launch saved', name: QualifiedName.parse('notes/note.saved'), payload: { body: 'the launch plan', note: 'n1' } };
    expect(eventText(record, { decl: decls[0] ?? EventDecl.parse({}) })).toBe('Note Launch saved\nnotes note saved\nthe launch plan');
    expect(nameWords('tasks/Task.created')).toBe('tasks Task created');
    expect(isLocalEmbedder(LOCAL)).toBe(true);
    expect(isLocalEmbedder(CLOUD)).toBe(false);
  });
});

describe('indexing events', () => {
  it('finds every event by its words, and embeds only the types that declare it and that the admin leaves on, in the background lane', async () => {
    const embedder = new RecordingEmbedder(CLOUD);
    const w = await world({ embedder });
    const saved = await w.emit('note.saved', { note: 'n1', title: 'Plans', body: 'the launch timeline' });
    const viewed = await w.emit('note.viewed', { note: 'n1', title: 'Launch' });
    await w.settle();
    expect(await w.vectorKeys()).toEqual([eventIndexKey(saved)]);
    expect(embedder.texts).toEqual(['Note Plans saved\nnotes note saved\nthe launch timeline']);
    expect(new Set(embedder.lanes)).toEqual(new Set(['background']));
    const found = await w.index.search({ query: 'launch', match: 'words' }, person(ADMIN, true));
    expect(found.map((hit) => hit.id).sort()).toEqual([saved.id, viewed.id].sort());
    // by meaning, only the embedded one
    const meant = await w.index.search({ query: 'launch', match: 'meaning' }, person(ADMIN, true));
    expect(meant.map((hit) => hit.id)).toEqual([saved.id]);
    expect(meant[0]).toMatchObject({ matched: 'meaning' });

    // the admin turns embedding off for the type: later ones are words only
    await w.catalog.update(QualifiedName.parse('notes/note.saved'), { embed: false }, ADMIN);
    const later = await w.emit('note.saved', { note: 'n2', title: 'Later', body: 'launch again' });
    await w.settle();
    expect(await w.vectorKeys()).toEqual([eventIndexKey(saved)]);
    expect((await w.index.search({ query: 'again', match: 'words' }, person(ADMIN, true))).map((hit) => hit.id)).toEqual([later.id]);
  });

  it('never gives a personal event to a cloud embedder unless the admin allows it; a local one embeds it', async () => {
    const cloud = new RecordingEmbedder(CLOUD);
    const w = await world({ embedder: cloud });
    const mail = await w.emit('mail.received', { owner: ANN, from: 'Ann', subject: 'The invoice' });
    await w.settle();
    expect(await w.vectorKeys()).toEqual([]);
    expect(cloud.texts).toEqual([]);
    // still found by its words, by its person
    expect((await w.index.search({ query: 'invoice' }, person(ANN))).map((hit) => hit.id)).toEqual([mail.id]);

    // allowed: the next one is embedded by the cloud embedder
    w.state.settings = { embedPersonalInCloud: true };
    const allowed = await w.emit('mail.received', { owner: ANN, from: 'Ann', subject: 'Another invoice' });
    await w.settle();
    expect(await w.vectorKeys()).toEqual([eventIndexKey(allowed)]);

    // a local embedder takes them without the setting
    const local = new RecordingEmbedder(LOCAL);
    const l = await world({ embedder: local });
    const own = await l.emit('mail.received', { owner: ANN, from: 'Ann', subject: 'Mail' });
    await l.settle();
    expect(await l.vectorKeys()).toEqual([eventIndexKey(own)]);
  });

  it('screens a personal event stored before an embedder connected: a cloud one never embeds it, and words still find it', async () => {
    const w = await world({ embedder: undefined });
    const mail = await w.emit('mail.received', { owner: ANN, from: 'Ann', subject: 'The invoice' });
    const saved = await w.emit('note.saved', { note: 'n1', title: 'Plans', body: 'the launch timeline' });
    await w.settle();
    // a cloud embedder connects and catches up: the note is embedded, the mail is withheld for good
    const cloud = new RecordingEmbedder(CLOUD);
    w.embedders.current = cloud;
    await w.settle();
    expect(await w.vectorKeys()).toEqual([eventIndexKey(saved)]);
    expect(cloud.texts.some((text) => text.includes('invoice'))).toBe(false);
    expect(await w.store.table('index').get({ embedder: CLOUD, kind: 'event', key: eventIndexKey(mail) })).toBeUndefined();
    expect((await w.index.search({ query: 'invoice' }, person(ANN))).map((hit) => hit.id)).toEqual([mail.id]);
  });

  it('drops the text and vectors of the events retention removes', async () => {
    const w = await world({ embedder: new RecordingEmbedder(CLOUD) });
    const old = await w.emit('note.saved', { note: 'n1', title: 'Old', body: 'launch' });
    w.state.now += 40 * DAY;
    const fresh = await w.emit('note.saved', { note: 'n2', title: 'Fresh', body: 'launch' });
    await w.settle();
    expect(await w.vectorKeys()).toEqual([eventIndexKey(old), eventIndexKey(fresh)].sort());
    const report = await sweepEvents({ store: w.store, clock: () => w.state.now, log: memoryLog().log, removed: (events) => w.index.removed(events) });
    expect(report.events).toBe(1);
    expect(await w.vectorKeys()).toEqual([eventIndexKey(fresh)]);
    expect(await w.store.text.search({ text: 'Old', kinds: ['event'], limit: 10 })).toEqual([]);
    expect((await w.index.search({ query: 'launch' }, person(ADMIN, true))).map((hit) => hit.id)).toEqual([fresh.id]);
  });
});

describe('searching events', () => {
  it('keeps to what the asker may see: their own personal events, never someone else\'s', async () => {
    const w = await world({ embedder: undefined });
    const anns = await w.emit('mail.received', { owner: ANN, from: 'Carol', subject: 'Invoice for March' });
    const bobs = await w.emit('mail.received', { owner: BOB, from: 'Carol', subject: 'Invoice for April' });
    const shared = await w.emit('note.viewed', { note: 'n1', title: 'Invoice template' });
    await w.settle();
    const ids = async (viewer: EventViewer, query?: string) => (await w.index.search({ ...(query === undefined ? {} : { query }) }, viewer)).map((hit) => hit.id).sort();
    expect(await ids(person(ANN), 'invoice')).toEqual([anns.id, shared.id].sort());
    expect(await ids(person(BOB), 'invoice')).toEqual([bobs.id, shared.id].sort());
    expect(await ids(person(ADMIN, true), 'invoice')).toEqual([anns.id, bobs.id, shared.id].sort());
    // newest first without words, the same rule
    expect(await ids(person(BOB))).toEqual([bobs.id, shared.id].sort());
    // an admin sees someone else's personal event listed, its payload withheld
    const asAdmin = await w.index.search({ query: 'March' }, person(ADMIN, true));
    expect(asAdmin[0]).toMatchObject({ id: anns.id, withheld: true });
    // narrowed by name, subject and time
    expect(await ids(person(ADMIN, true), undefined)).toHaveLength(3);
    expect((await w.index.search({ events: ['*/note.viewed'] }, person(ADMIN, true))).map((hit) => hit.id)).toEqual([shared.id]);
    expect((await w.index.search({ subject: { kind: 'resource', id: 'n1' } }, person(BOB))).map((hit) => hit.id)).toEqual([shared.id]);
    expect(await w.index.search({ to: w.state.now }, person(ADMIN, true))).toEqual([]);
  });
});

/** A first-come server, as Ollama serves calls: each takes `perText` ms a text after every call before it. */
function fifoServer(provider: string, perText: number): PoolMember & { readonly calls: Array<{ lane: EmbedLane; ahead: number }> } {
  let queue: Promise<unknown> = Promise.resolve();
  let pending = 0;
  const calls: Array<{ lane: EmbedLane; ahead: number }> = [];
  return {
    provider, maxBatch: 32, concurrency: 2, calls,
    async embed(inputs: readonly EmbedInput[], lane: EmbedLane) {
      calls.push({ lane, ahead: pending });
      pending += inputs.length;
      const mine = queue.then(() => new Promise((resolve) => setTimeout(resolve, inputs.length * perText)));
      queue = mine;
      try { await mine; } finally { pending -= inputs.length; }
      return inputs.map((input) => wordVector(typeof input === 'string' ? input : ''));
    },
  };
}

describe('chat first under an events backlog', () => {
  it('embeds a backlog of events in small background chunks, so a chat query waits behind one chunk at most', async () => {
    const PER_TEXT = 2;
    const pool = new EmbedPool({ name: LOCAL, log: memoryLog().log, backoff: { first: 5, most: 20 }, attempts: 3, background: { chunk: 8, inFlight: 1 } });
    const server = fifoServer('ollama/a', PER_TEXT);
    pool.setMembers([server]);
    const pooled: Embedder = {
      name: LOCAL, dimensions: 3, maxInput: 1_000, parallel: () => 2,
      embed: (inputs, lane = 'background', task = 'document') => pool.embed(inputs, { lane, task }),
    };
    const w = await world({ embedder: pooled });
    for (let i = 0; i < 200; i += 1) await w.emit('note.saved', { note: `n${String(i)}`, title: `Note ${String(i)}`, body: 'launch plan' });
    await w.index.flush();
    const backlog = w.indexer.backfill();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    await pool.embed(['what launched'], { lane: 'chat', task: 'query' });
    const waited = Date.now() - started;
    await backlog;
    const chat = server.calls.find((call) => call.lane === 'chat');
    // the query found one background chunk (8 texts) at most ahead of it at the server
    expect(chat?.ahead ?? -1).toBeLessThanOrEqual(8);
    expect(waited).toBeLessThan(8 * PER_TEXT + PER_TEXT + 80);
    expect(server.calls.filter((call) => call.lane !== 'chat').every((call) => call.lane === 'background')).toBe(true);
    expect(await w.vectorKeys()).toHaveLength(200);
  });
});
