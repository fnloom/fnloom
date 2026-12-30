/**
 * The sync engine on its own, over the SDK's link runtime and the fake hub, with a service in memory: what the calendar
 * systems' tests don't reach. An item shared by two scopes leaves one and stays for the other (`#leave`); the off and
 * delete chores resume across ticks within their budget; a save another writer moved on is read again and redone (up
 * to four times, keeping their `ext`), and fails the pass after that; the timer with no fn to run as the owner; and the
 * per-page batching: one batch read and one batch save of records a page, one store transaction for its rows, one
 * record at a time on a hub without batches, and a refused save that keeps the rest of its page; and a batch the hub
 * saved whose answer was lost, whose records are found and taken over on the next pass instead of made again.
 */
import { QualifiedName, mintId, type ConnectionId, type DataRecord, type Json, type OutcomeWire, type RunConnection } from '@fnloom/core';
import { reject } from '@ayepi/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { hub } from '../../hub.ts';
import { g } from '../../gin.ts';
import { type } from '../../declare.ts';
import { store } from '../../store.ts';
import { system } from '../../system.ts';
import { SYNC_GROUP, syncEvents, syncFns, syncKind, syncedFields, type SyncWords } from '../../sync/shapes.ts';
import { testHub, type TestSystem } from '../../testing/index.ts';
import { TEST_USER } from '../testing.ts';
import { SyncEngine, syncFnImpls, syncKindImpl, syncLifecycle, syncMigrations, type SyncItemChange, type SyncPage, type SyncRead, type SyncSource } from './index.ts';

const WORDS: SyncWords = {
  system: 'notes', service: 'Notebook', items: 'notes', scope: 'folder', scopes: 'folders', scopeExamples: ['inbox'], scopeSource: 'list_folders',
  backDays: 0, keep: { options: ['all'], default: 'all', docs: 'What to keep of each note.' }, record: 'Note',
};

const Note = type({
  description: 'A note from the person\'s notebook, kept by sync as their own record.',
  shape: g.obj({ title: g.field(g.text(), { docs: 'Its title.' }), folder: g.field(g.text(), { docs: 'Its folder.' }), ...syncedFields() }),
  display: { label: 'Note', plural: 'Notes', title: 'title' as const },
  records: { shape: 'table' as const, owner: 'person' as const, search: { text: ['title'] } },
});

const notes = system('notes', { description: 'Keeps a copy of a notebook.', groups: [SYNC_GROUP], grants: { hub: ['connections', 'data', 'runs', 'fns', 'events'], calls: [hub.fns.fns_save.name] } }).with({
  types: { Note },
  events: { ...syncEvents },
  kinds: { sync: syncKind(WORDS) },
  fns: { ...syncFns(WORDS) },
  store: store({ description: 'The sync\'s state.' }),
});

/** A notebook in memory: folders of notes, listed newest first in pages, then changes from a cursor. */
class Notebook implements SyncSource<undefined> {
  readonly folders = new Map<string, Map<string, { title: string }>>();
  /** Changes since each cursor: the cursor is how many there were. */
  readonly changes: Array<{ folder: string; id: string; removed?: true }> = [];
  pageSize = 3;

  put(folder: string, id: string, title: string, log = true): void {
    const notes = this.folders.get(folder) ?? new Map<string, { title: string }>();
    notes.set(id, { title });
    this.folders.set(folder, notes);
    if (log) { this.changes.push({ folder, id }); }
  }

  drop(folder: string, id: string): void {
    this.folders.get(folder)?.delete(id);
    this.changes.push({ folder, id, removed: true });
  }

  scope(_client: undefined, named: string): Promise<{ id: string; name: string }> {
    return Promise.resolve({ id: named, name: named });
  }

  page(_client: undefined, read: SyncRead): Promise<SyncPage> {
    const folder = this.folders.get(read.scope.id) ?? new Map<string, { title: string }>();
    const value = (id: string, note: { title: string }) => ({ id, value: { title: note.title, folder: read.scope.id } });
    if (read.phase === 'full') {
      const all = [...folder.entries()];
      const at = Number(read.position ?? '0');
      const items = all.slice(at, at + this.pageSize).map(([id, note]) => value(id, note));
      return Promise.resolve(at + this.pageSize >= all.length ? { items, cursor: String(this.changes.length), estimate: all.length } : { items, next: String(at + this.pageSize), estimate: all.length });
    }
    const since = this.changes.slice(Number(read.position ?? '0')).filter((change) => change.folder === read.scope.id);
    const items = since.filter((change) => change.removed !== true && folder.has(change.id)).map((change) => value(change.id, folder.get(change.id) ?? { title: '' }));
    return Promise.resolve({ items, removed: since.filter((change) => change.removed === true).map((change) => change.id), cursor: String(this.changes.length) });
  }
}

const TYPE = QualifiedName.parse('notes/Note');
const Value = z.object({ title: z.string(), folder: z.string(), providerId: z.string(), syncing: z.boolean(), ext: z.record(z.string(), z.unknown()).optional() }).loose();

function done(outcome: OutcomeWire): Json {
  if (outcome.status !== 'done') { throw new Error(`expected done, got ${JSON.stringify(outcome)}`); }
  return outcome.result;
}

const Status = z.object({ syncs: z.array(z.object({ scope: z.string(), state: z.string(), phase: z.string(), items: z.number(), error: z.string().optional() }).loose()), note: z.string().optional() });

describe('the sync engine', () => {
  let kit: TestSystem<'notes', typeof notes['defs']>;
  let notebook: Notebook;
  let engine: SyncEngine<undefined>;
  let connection: RunConnection;
  let told: SyncItemChange[];
  let now: number;

  async function start(options: { dataBatch?: boolean; choreBudget?: number; pageBudget?: number } = {}): Promise<void> {
    engine = new SyncEngine<undefined>({
      words: WORDS, type: notes.types.Note, kind: notes.kinds.sync, source: notebook, clock: { now: () => now }, tick: 0,
      ...(options.choreBudget === undefined ? {} : { choreBudget: options.choreBudget }), ...(options.pageBudget === undefined ? {} : { pageBudget: options.pageBudget }),
      onItem: (change) => { told.push(change); return Promise.resolve(); },
    });
    const life = syncLifecycle(engine);
    kit = await testHub(notes, {
      lifecycle: { started: (ctx) => life.started(ctx), stopping: () => life.stopping() },
      kinds: { sync: syncKindImpl(engine) },
      fns: syncFnImpls<undefined, unknown>(engine, { notConnected: 'Connect your notebook first.', open: () => undefined, problem: () => undefined }),
    }, { config: {}, serve: { store: { migrations: syncMigrations } }, hub: { ...(options.dataBatch === undefined ? {} : { dataBatch: options.dataBatch }) } });
    kit.hub.onCall = (call) => Promise.resolve(kit.hub.fns.settle(call) ?? { status: 'done', result: null });
  }

  const call = async (fn: string, args: Json): Promise<Json> => done(await kit.hub.run(QualifiedName.parse(`notes/${fn}`), args, { connection }));
  const records = (): DataRecord[] => kit.hub.data.of(TYPE);
  const byNote = (id: string): DataRecord | undefined => records().find((record) => Value.parse(record.value).providerId === id);
  const titles = (): string[] => records().map((record) => Value.parse(record.value).title).sort();
  const status = async () => Status.parse(await call('sync_status', {}));

  beforeEach(() => {
    now = Date.parse('2026-12-29T12:00:00Z');
    notebook = new Notebook();
    told = [];
    const id: ConnectionId = mintId('connection');
    const account = { id, label: 'ann@example.com', isDefault: true, status: 'connected' as const };
    connection = { id, owner: TEST_USER.id, credentials: { token: 't' }, settings: {}, account, accounts: [account] };
  });
  afterEach(async () => { await kit.stop(); });

  it('keeps an item two folders share while either holds it, and removes its record when neither does', async () => {
    await start();
    notebook.put('inbox', 'n1', 'Shared');
    notebook.put('work', 'n1', 'Shared');
    notebook.put('inbox', 'n2', 'Inbox only');
    await call('sync_on', { scopes: ['inbox', 'work'] });
    await call('sync_now', {});
    expect(titles()).toEqual(['Inbox only', 'Shared']);
    expect((await status()).syncs.map((one) => `${one.scope}:${String(one.items)}`)).toEqual(['inbox:2', 'work:1']);
    // gone from the inbox: still in work, so its record stays
    notebook.drop('inbox', 'n1');
    await call('sync_now', {});
    expect(titles()).toEqual(['Inbox only', 'Shared']);
    expect((await status()).syncs.map((one) => `${one.scope}:${String(one.items)}`)).toEqual(['inbox:1', 'work:1']);
    expect(told.filter((change) => change.kind === 'removed').map((change) => `${change.item}:${change.scope.id}`)).toEqual(['n1:inbox']);
    // turning work off freezes nothing the inbox still syncs, and freezes what only work held
    notebook.put('inbox', 'n1', 'Shared');
    await call('sync_now', {});
    await call('sync_off', { scopes: ['work'] });
    expect(Value.parse(byNote('n1')?.value).syncing).toBe(true);
    // gone from both: removed
    await call('sync_on', { scopes: ['work'] });
    await call('sync_now', {});
    notebook.drop('inbox', 'n1');
    notebook.drop('work', 'n1');
    await call('sync_now', {});
    expect(titles()).toEqual(['Inbox only']);
    expect((await status()).syncs.map((one) => `${one.scope}:${String(one.items)}`)).toEqual(['inbox:1', 'work:0']);
  });

  it('freezes a folder turned off a budget at a time, picking up where it stopped on the next tick, then deletes it the same way', async () => {
    await start({ choreBudget: 2 });
    for (let i = 1; i <= 5; i += 1) { notebook.put('inbox', `n${String(i)}`, `Note ${String(i)}`); }
    await call('sync_on', { scopes: ['inbox'] });
    await call('sync_now', {});
    await call('sync_now', {});
    expect(records()).toHaveLength(5);
    const frozen = () => records().filter((record) => !Value.parse(record.value).syncing).length;
    // turning off does one budget of the chore at once
    await call('sync_off', {});
    expect(frozen()).toBe(2);
    expect((await status()).syncs[0]?.phase).toBe('freezing the copy');
    await engine.tick();
    expect(frozen()).toBe(4);
    await engine.tick();
    expect(frozen()).toBe(5);
    await engine.tick();
    expect((await status()).syncs[0]?.phase).toBe('off, the copy kept frozen');
    await call('sync_delete_records', {});
    expect(records()).toHaveLength(3);
    await engine.tick();
    expect(records()).toHaveLength(1);
    await engine.tick();
    expect(records()).toHaveLength(0);
    await engine.tick();
    expect((await status()).syncs).toEqual([]);
  });

  it('reads a record another writer moved on again and keeps what they wrote, up to four tries', async () => {
    await start();
    notebook.put('inbox', 'n1', 'First');
    await call('sync_on', { scopes: ['inbox'] });
    await call('sync_now', {});
    const record = byNote('n1');
    if (record === undefined) { throw new Error('no record'); }
    // an enricher writes ext between the sync's read and its save, three times over
    const data = kit.hub.data;
    const save = data.save.bind(data);
    let moves = 3;
    data.save = (body, time) => {
      if (body.expect !== undefined && moves > 0) {
        moves -= 1;
        const current = data.records.get(record.id);
        if (current !== undefined) { save({ type: TYPE, id: current.id, value: { ...Value.parse(current.value), ext: { enricher: { n: 3 - moves } } } }); }
      }
      return save(body, time);
    };
    notebook.put('inbox', 'n1', 'Second');
    expect((await status()).syncs[0]?.error).toBeUndefined();
    await call('sync_now', {});
    expect(Value.parse(byNote('n1')?.value)).toMatchObject({ title: 'Second', ext: { enricher: { n: 3 } } });
    expect((await status()).syncs[0]?.error).toBeUndefined();
    // moved on every time: after the fourth try the pass fails, with the problem kept on the folder
    moves = 100;
    notebook.put('inbox', 'n1', 'Third');
    await call('sync_now', {});
    expect((await status()).syncs[0]?.error).toMatch(/version/);
    expect(Value.parse(byNote('n1')?.value).title).toBe('Second');
    expect(records()).toHaveLength(1);
  });

  it('tells the owner, on each folder, that the background sync has no fn to run as them', async () => {
    await start();
    notebook.put('inbox', 'n1', 'First');
    await call('sync_on', { scopes: ['inbox', 'work'] });
    kit.hub.kindFns = [];
    await engine.tick();
    expect(kit.hub.starts).toEqual([]);
    const syncs = (await status()).syncs;
    expect(syncs.map((one) => one.error)).toEqual([expect.stringContaining('has no fn to run as you'), expect.stringContaining('has no fn to run as you')]);
    // once there is one, the next look starts it
    now += 10 * 60_000;
    kit.hub.kindFns = [{ fn: QualifiedName.parse('notes/background_sync_x'), kind: QualifiedName.parse('notes/sync'), owner: TEST_USER.id, title: 'Background sync', version: 1, payload: {}, removed: false, updatedAt: now }];
    // the owner's fns are listed again at most once a minute
    now += 61_000;
    await engine.tick();
    expect(kit.hub.starts).toHaveLength(1);
  });

  it('makes one batch read and one batch save of records a page, and one store transaction for its rows', async () => {
    await start({ pageBudget: 100 });
    for (let i = 1; i <= 9; i += 1) { notebook.put('inbox', `n${String(i)}`, `Note ${String(i)}`); }
    await call('sync_on', { scopes: ['inbox'] });
    kit.hub.dataCalls.clear();
    await call('sync_now', {});
    expect(records()).toHaveLength(9);
    // three pages of three new notes: nothing to read back, one save each
    expect(Object.fromEntries(kit.hub.dataCalls)).toEqual({ recordsSave: 3 });
    expect(told.filter((change) => change.kind === 'added')).toHaveLength(9);
    // a change to two of them: one read of their records (ext, version) and one save, the unchanged ones untouched
    notebook.put('inbox', 'n2', 'Two again');
    notebook.put('inbox', 'n5', 'Five again');
    kit.hub.dataCalls.clear();
    await call('sync_now', {});
    expect(Object.fromEntries(kit.hub.dataCalls)).toEqual({ recordsGet: 1, recordsSave: 1 });
    expect(titles()).toContain('Two again');
    expect(told.filter((change) => change.kind === 'changed').map((change) => [change.item, change.before?.['title']])).toEqual([['n2', 'Note 2'], ['n5', 'Note 5']]);
    // removals: one read for what is told, one batch removal
    notebook.drop('inbox', 'n1');
    notebook.drop('inbox', 'n3');
    kit.hub.dataCalls.clear();
    await call('sync_now', {});
    expect(Object.fromEntries(kit.hub.dataCalls)).toEqual({ recordsGet: 1, recordsRemove: 1 });
    expect(records()).toHaveLength(7);
    expect((await status()).syncs[0]?.items).toBe(7);
  });

  it('goes one record at a time on a hub without batches, to the same copy', async () => {
    await start({ dataBatch: false });
    for (let i = 1; i <= 4; i += 1) { notebook.put('inbox', `n${String(i)}`, `Note ${String(i)}`); }
    await call('sync_on', { scopes: ['inbox'] });
    kit.hub.dataCalls.clear();
    await call('sync_now', {});
    expect(Object.fromEntries(kit.hub.dataCalls)).toEqual({ saveRecord: 4 });
    notebook.put('inbox', 'n2', 'Two again');
    notebook.drop('inbox', 'n4');
    kit.hub.dataCalls.clear();
    await call('sync_now', {});
    expect(Object.fromEntries(kit.hub.dataCalls)).toEqual({ record: 2, saveRecord: 1, removeRecord: 1 });
    expect(titles()).toEqual(['Note 1', 'Note 3', 'Two again']);
  });

  it('keeps the rest of a page when the hub refuses one save, fails the pass, and copies nothing twice when it goes on', async () => {
    await start();
    for (let i = 1; i <= 3; i += 1) { notebook.put('inbox', `n${String(i)}`, `Note ${String(i)}`); }
    notebook.put('inbox', 'n2', '');
    await call('sync_on', { scopes: ['inbox'] });
    const data = kit.hub.data;
    const save = data.save.bind(data);
    let refuse = true;
    data.save = (body, time) => {
      if (refuse && Value.parse(body.value).title === '') { throw reject(400, 'BAD_VALUE', 'The title is empty.'); }
      return save(body, time);
    };
    await call('sync_now', {});
    expect((await status()).syncs[0]?.error).toBeDefined();
    expect(titles()).toEqual(['Note 1', 'Note 3']);
    refuse = false;
    await call('sync_now', {});
    expect(titles()).toEqual(['', 'Note 1', 'Note 3']);
    expect((await status()).syncs[0]).toMatchObject({ items: 3, phase: 'up to date' });
    expect(told.filter((change) => change.kind === 'added')).toHaveLength(3);
  });

  it('takes over the records of a batch the hub saved whose answer was lost, instead of making them again', async () => {
    await start();
    for (let i = 1; i <= 3; i += 1) { notebook.put('inbox', `n${String(i)}`, `Note ${String(i)}`); }
    notebook.put('work', 'w1', 'Work one');
    await call('sync_on', { scopes: ['inbox', 'work'] });
    const data = kit.hub.data;
    const saveMany = data.saveMany.bind(data);
    let lose = 1;
    // the hub saves the first batch, then the link drops before its answer comes back
    data.saveMany = (body, time) => {
      const saved = saveMany(body, time);
      if (lose > 0) { lose -= 1; throw new Error('The link to the hub dropped.'); }
      return saved;
    };
    // an enricher writes to one of them before the sync looks again: what it wrote is kept
    await call('sync_now', {});
    expect((await status()).syncs.find((one) => one.scope === 'inbox')?.error).toMatch(/dropped/);
    expect(records()).toHaveLength(4);
    const n2 = byNote('n2');
    if (n2 === undefined) { throw new Error('no record'); }
    data.save({ type: TYPE, id: n2.id, value: { ...Value.parse(n2.value), ext: { enricher: { tagged: true } } } });
    // a note the service no longer lists by then is still kept in the folder, and written over once it is listed again
    notebook.folders.get('inbox')?.delete('n3');
    told.length = 0;
    await call('sync_now', {});
    expect(records()).toHaveLength(4);
    expect((await status()).syncs.map((one) => [one.scope, one.items, one.error])).toEqual([['inbox', 3, undefined], ['work', 1, undefined]]);
    expect(Value.parse(byNote('n2')?.value).ext).toEqual({ enricher: { tagged: true } });
    expect(told.filter((change) => change.scope.id === 'inbox').map((change) => `${change.kind}:${change.item}`)).toEqual(['added:n1', 'added:n2']);
    notebook.put('inbox', 'n3', 'Three again');
    await call('sync_now', {});
    expect(records()).toHaveLength(4);
    expect(Value.parse(byNote('n3')?.value).title).toBe('Three again');
    expect((await status()).syncs.find((one) => one.scope === 'inbox')?.items).toBe(3);
  });
});
