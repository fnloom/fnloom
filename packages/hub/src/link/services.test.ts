import { createHash } from 'node:crypto';
import { ApiError } from '@ayepi/core';
import { ActorId, ContentRef, IDS, InstanceName, MAIN_INSTANCE, QualifiedName, SessionId, SystemName, type DeliveryRecord, type Json, type LinkSession, type TypeRecord } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { makeRun } from '../chat/testing.ts';
import { openTestStore } from '../store/fixtures.ts';
import type { SqliteStore } from '../store/sqlite.ts';
import { linkPayload } from '../testing.ts';
import { ChunkedUploads, LinkServices, linkServiceHandlers, type LinkServiceDeps } from './services.ts';

const FS: LinkSession = { system: SystemName.parse('fs'), instance: MAIN_INSTANCE, boot: 'i1' };
const SHOP: LinkSession = { system: SystemName.parse('shop'), instance: MAIN_INSTANCE, boot: 'i2' };
const ADA = ActorId.parse('act_ada');
const RUN = IDS.run.parse('run_one');
const ref = (hash: string, size: number): ContentRef => ContentRef.parse({ hash: hash.padEnd(64, '0'), size, mime: 'text/plain' });

/** Stored bytes, by hash. */
class FakeContent {
  readonly stored = new Map<string, Uint8Array>();
  put(bytes: Uint8Array, mime: string): Promise<ContentRef> {
    const hash = createHash('sha256').update(bytes).digest('hex');
    this.stored.set(hash, bytes);
    return Promise.resolve(ContentRef.parse({ hash, size: bytes.length, mime }));
  }
  has(given: ContentRef): Promise<boolean> {
    return Promise.resolve(this.stored.has(given.hash));
  }
  read(given: ContentRef, offset: number, length: number): Promise<Uint8Array> {
    return Promise.resolve((this.stored.get(given.hash) ?? new Uint8Array()).slice(offset, offset + length));
  }
}

let store: SqliteStore | undefined;
afterEach(async () => { await store?.close(); store = undefined; });

/** Services over a real in-memory store, with fakes for the rest; returns what they recorded. */
async function services(overrides: Partial<LinkServiceDeps> = {}) {
  const opened = await openTestStore();
  store = opened;
  const content = new FakeContent();
  const attached: Array<{ run: string; part: unknown }> = [];
  const state: Array<{ op: string; owner: unknown; input?: unknown }> = [];
  let now = 1_000;
  const types: Record<string, TypeRecord> = {};
  const notices: unknown[] = [];
  const deps: LinkServiceDeps = {
    store: () => opened,
    content: () => content,
    catalog: () => ({
      attachment: (name) => Promise.resolve(name === 'fs/diff' ? { name: 'diff', description: 'A diff.', data: { name: 'obj', props: {} } } : undefined),
      check: (_system, _type, value: Json) => Promise.resolve(typeof value === 'object' && value !== null ? [] : ['not an object']),
      typeClosure: (names) => Promise.resolve({ order: names.filter((n) => n in types), missing: names.filter((n) => !(n in types)) }),
      type: (name) => Promise.resolve(types[name]),
      fn: () => Promise.resolve(undefined),
    }),
    state: () => ({
      get: (owner) => { state.push({ op: 'get', owner }); return Promise.resolve({ values: { cwd: '/x' }, version: 3 }); },
      set: (owner, input) => { state.push({ op: 'set', owner, input }); return Promise.resolve({ version: 4 }); },
    }),
    turns: () => ({ attach: (run, part) => { attached.push({ run, part }); return Promise.resolve(); } }),
    maxUpload: 10,
    uploadTtl: 1_000,
    maxUploads: 4,
    clock: () => now,
    bus: () => ({ publish: (topic, event) => { notices.push({ topic, event }); } }),
    ...overrides,
  };
  await opened.table('runs').insert(makeRun({ id: RUN, fn: 'fs/bash', turn: IDS.turn.parse('trn_one'), actor: ADA }));
  return { services: new LinkServices(deps), store: opened, content, attached, state, types, notices, advance: (ms: number) => { now += ms; } };
}

describe('uploads in chunks', () => {
  it('stores the bytes once the last chunk arrives, and keeps two systems\' uploads apart', async () => {
    const { services: s, content } = await services();
    expect(await s.upload(FS, { upload: 'u', chunk: Buffer.from('he').toString('base64'), last: false, mime: 'text/plain' })).toEqual({});
    await s.upload(SHOP, { upload: 'u', chunk: Buffer.from('zz').toString('base64'), last: false, mime: 'text/plain' });
    const done = await s.upload(FS, { upload: 'u', chunk: Buffer.from('llo').toString('base64'), last: true, mime: 'text/plain' });
    expect(done.ref?.size).toBe(5);
    expect(new TextDecoder().decode(content.stored.get(done.ref?.hash ?? ''))).toBe('hello');
  });

  it('refuses an upload over the limit and forgets ones left unfinished too long', async () => {
    const { content } = await services();
    let now = 0;
    const uploads = new ChunkedUploads({ content: () => content, maxUpload: 4, uploadTtl: 100, maxUploads: 4, clock: () => now });
    await expect(uploads.add(FS, { upload: 'big', chunk: Buffer.from('12345').toString('base64'), last: true, mime: 'x' })).rejects.toMatchObject({ status: 413 });
    await uploads.add(FS, { upload: 'slow', chunk: Buffer.from('ab').toString('base64'), last: false, mime: 'x' });
    expect(uploads.size).toBe(1);
    now = 500;
    await uploads.add(FS, { upload: 'other', chunk: Buffer.from('c').toString('base64'), last: false, mime: 'x' });
    expect(uploads.size).toBe(1);
  });
});

describe('uploads in progress', () => {
  it('lets one system have only so many at once, leaving other systems and finished ones alone', async () => {
    const { content } = await services();
    const uploads = new ChunkedUploads({ content: () => content, maxUpload: 100, uploadTtl: 1_000, maxUploads: 2, clock: () => 0 });
    const chunk = (upload: string, last = false) => ({ upload, chunk: Buffer.from('a').toString('base64'), last, mime: 'x' });
    await uploads.add(FS, chunk('one'));
    await uploads.add(FS, chunk('two'));
    // a third at once is refused, before any of its bytes are kept
    await expect(uploads.add(FS, chunk('three'))).rejects.toMatchObject({ status: 429, code: 'TOO_MANY_UPLOADS' });
    expect(uploads.size).toBe(2);
    // the ones it has go on, another system has its own count, and a finished one makes room
    await uploads.add(FS, chunk('one'));
    await uploads.add(SHOP, chunk('one'));
    await uploads.add(FS, chunk('two', true));
    await uploads.add(FS, chunk('three'));
    expect(uploads.size).toBe(3);
  });

  it("keeps a fleet's instances' uploads apart, so one can't add bytes to another's", async () => {
    const { content } = await services();
    const uploads = new ChunkedUploads({ content: () => content, maxUpload: 100, uploadTtl: 1_000, maxUploads: 4, clock: () => 0 });
    const other: LinkSession = { ...FS, instance: InstanceName.parse('b'), boot: 'i3' };
    const piece = (text: string, last: boolean) => ({ upload: 'u1', chunk: Buffer.from(text).toString('base64'), last, mime: 'text/plain' });
    await uploads.add(FS, piece('mine', false));
    // the attack: instance b sends a chunk under instance main's upload id
    await uploads.add(other, piece('evil', false));
    const { ref } = await uploads.add(FS, piece('!', true));
    expect(Buffer.from(content.stored.get(ref?.hash ?? '') ?? []).toString()).toBe('mine!');
  });
});

describe('content', () => {
  it('reads a slice back in base64, and 404s for content it doesn\'t have', async () => {
    const { services: s, content } = await services();
    const stored = await content.put(new TextEncoder().encode('abcdef'), 'text/plain');
    expect(await s.content(FS, { ref: stored, offset: 2, length: 3 })).toEqual({ chunk: Buffer.from('cde').toString('base64') });
    await expect(s.content(FS, { ref: ref('ab', 1), offset: 0, length: 1 })).rejects.toBeInstanceOf(ApiError);
  });
});

describe('state, settings and attachments for a system\'s own runs', () => {
  it('reads and writes state only for runs the asking system ran', async () => {
    const { services: s, state } = await services();
    expect(await s.stateGet(FS, { run: RUN })).toEqual({ values: { cwd: '/x' }, version: 3 });
    expect(await s.stateSet(FS, { run: RUN }, { patch: { cwd: '/y' }, clear: [] })).toEqual({ version: 4 });
    await expect(s.stateGet(SHOP, { run: RUN })).rejects.toMatchObject({ status: 403 });
    await expect(s.stateGet(FS, { delivery: IDS.delivery.parse('dlv_none') })).rejects.toMatchObject({ status: 404 });
    expect(state.map((e) => e.op)).toEqual(['get', 'set']);
  });

  it("refuses another instance of the fleet a run its instance ran", async () => {
    const { services: s, store: opened } = await services();
    const own = IDS.run.parse('run_mine');
    await opened.table('runs').insert(makeRun({ id: own, fn: 'fs/bash', turn: IDS.turn.parse('trn_one'), actor: ADA, instance: MAIN_INSTANCE }));
    const other: LinkSession = { ...FS, instance: InstanceName.parse('b'), boot: 'i3' };
    await expect(s.stateGet(other, { run: own })).rejects.toMatchObject({ status: 403, code: 'NOT_YOUR_RUN' });
    await expect(s.stateSet(other, { run: own }, { patch: { cwd: '/y' }, clear: [] })).rejects.toMatchObject({ status: 403 });
    await expect(s.setting(other, { run: own, setting: QualifiedName.parse('fs/x') })).rejects.toMatchObject({ status: 403 });
    await expect(s.attach(other, { run: own, item: { link: { url: 'https://a.example', title: 'a' } } })).rejects.toMatchObject({ status: 403 });
    await expect(s.content(other, { ref: ref('ab', 1), offset: 0, length: 1, run: own })).rejects.toMatchObject({ status: 403 });
    expect(await s.stateGet(FS, { run: own })).toMatchObject({ version: 3 });
  });

  it('reads and writes state only for deliveries that went to the asking system', async () => {
    const { services: s, store: db, state } = await services();
    const delivery = (id: string, system: LinkSession['system']): DeliveryRecord => ({
      id: IDS.delivery.parse(id), system, kind: { action: 'echo', input: {} }, session: SessionId.parse('ses_one'), actor: ADA, status: 'delivered', attempts: 1, createdAt: 0,
    });
    const mine = await db.table('deliveries').insert(delivery('dlv_fs', FS.system));
    const theirs = await db.table('deliveries').insert(delivery('dlv_shop', SHOP.system));
    expect(await s.stateGet(FS, { delivery: mine.id })).toEqual({ values: { cwd: '/x' }, version: 3 });
    expect(await s.stateSet(FS, { delivery: mine.id }, { patch: { cwd: '/y' }, clear: [] })).toEqual({ version: 4 });
    await expect(s.stateGet(FS, { delivery: theirs.id })).rejects.toMatchObject({ status: 403, code: 'NOT_YOUR_DELIVERY' });
    await expect(s.stateSet(FS, { delivery: theirs.id }, { patch: { cwd: '/z' }, clear: [] })).rejects.toMatchObject({ status: 403, code: 'NOT_YOUR_DELIVERY' });
    await expect(s.stateGet(SHOP, { delivery: mine.id })).rejects.toMatchObject({ status: 403, code: 'NOT_YOUR_DELIVERY' });
    await expect(s.stateSet(FS, { delivery: IDS.delivery.parse('dlv_none') }, { patch: {}, clear: [] })).rejects.toMatchObject({ status: 404, code: 'DELIVERY_NOT_FOUND' });
    // only the asking system's own delivery reached the state service
    expect(state).toEqual([{ op: 'get', owner: { delivery: mine.id } }, { op: 'set', owner: { delivery: mine.id }, input: { patch: { cwd: '/y' }, clear: [] } }]);
  });

  it('answers a setting with the person\'s own value, else their group\'s', async () => {
    const { services: s, store: db } = await services();
    const setting = QualifiedName.parse('fs/shell');
    expect(await s.setting(FS, { run: RUN, setting })).toEqual({});
    const group = ActorId.parse('act_team');
    await db.table('memberships').insert({ group, user: ADA, addedBy: ADA, addedAt: 0 });
    await db.table('actorSettings').put({ setting, actor: group, value: { allow: ['ls'] }, setBy: ADA, updatedAt: 0 });
    expect(await s.setting(FS, { run: RUN, setting })).toEqual({ value: { allow: ['ls'] } });
    await db.table('actorSettings').put({ setting, actor: ADA, value: { allow: ['git'] }, setBy: ADA, updatedAt: 0 });
    expect(await s.setting(FS, { run: RUN, setting })).toEqual({ value: { allow: ['git'] } });
  });

  it('attaches links as they are and system attachments once their data fits', async () => {
    const { services: s, attached } = await services();
    await s.attach(FS, { run: RUN, item: { link: { url: 'https://example.com', title: 'x' } } });
    await s.attach(FS, { run: RUN, item: { attachment: QualifiedName.parse('fs/diff'), data: { path: 'a' }, title: 'a' } });
    await expect(s.attach(FS, { run: RUN, item: { attachment: QualifiedName.parse('fs/diff'), data: 'nope', title: 'a' } })).rejects.toMatchObject({ status: 400 });
    await expect(s.attach(FS, { run: RUN, item: { attachment: QualifiedName.parse('fs/none'), data: {}, title: 'a' } })).rejects.toMatchObject({ status: 404 });
    expect(attached.map((a) => a.part)).toEqual([
      { type: 'link', link: { url: 'https://example.com', title: 'x' } },
      { type: 'attachment', attachment: 'fs/diff', data: { path: 'a' }, title: 'a', run: RUN },
    ]);
  });

  it('sends a file to the person only once its bytes are in the hub', async () => {
    const { services: s, attached, content } = await services();
    const missing = { hash: 'b'.repeat(64), size: 3, mime: 'text/plain' };
    await expect(s.attach(FS, { run: RUN, item: { link: { file: missing, title: 'gone.txt' } } })).rejects.toMatchObject({ status: 404 });
    const shared = await content.put(new TextEncoder().encode('hi!'), 'text/plain');
    await s.attach(FS, { run: RUN, item: { link: { file: shared, title: 'hi.txt' } } });
    expect(attached.map((a) => a.part)).toEqual([{ type: 'link', link: { file: shared, title: 'hi.txt' } }]);
  });

  it('names on an attachment the instance whose run made it, so the chat draws it with that build', async () => {
    const { services: s, attached, store: db } = await services();
    const own = IDS.run.parse('run_inst');
    await db.table('runs').insert(makeRun({ id: own, fn: 'fs/edit', turn: IDS.turn.parse('trn_one'), actor: ADA, instance: MAIN_INSTANCE }));
    await s.attach(FS, { run: own, item: { attachment: QualifiedName.parse('fs/diff'), data: { path: 'a' }, title: 'a' } });
    expect(attached.map((a) => a.part)).toEqual([{ type: 'attachment', attachment: 'fs/diff', data: { path: 'a' }, title: 'a', run: own, instance: MAIN_INSTANCE }]);
  });
});

describe('the link handlers', () => {
  it('passes a word from a system to the admins as the asking system', async () => {
    const { services: s, notices } = await services();
    await linkServiceHandlers(s).notifyAdmins(linkPayload({ title: 'Disabled', body: 'It crashed five times.' }, FS));
    expect(notices).toEqual([{ topic: 'system.notice', event: { system: FS.system, title: 'Disabled', body: 'It crashed five times.' } }]);
  });

  it('hands each endpoint\'s body to its service as the asking system', async () => {
    const { services: s, state, attached, types, content } = await services();
    const handlers = linkServiceHandlers(s);
    const cwd = { cwd: '/y' };
    expect(await handlers.stateGet(linkPayload({ owner: { run: RUN } }, FS))).toEqual({ values: { cwd: '/x' }, version: 3 });
    expect(await handlers.stateSet(linkPayload({ owner: { run: RUN }, patch: cwd, clear: ['old'], version: 3 }, FS))).toEqual({ version: 4 });
    expect(await handlers.stateSet(linkPayload({ owner: { run: RUN }, patch: cwd, clear: [] }, FS))).toEqual({ version: 4 });
    await expect(handlers.stateGet(linkPayload({ owner: { run: RUN } }, SHOP))).rejects.toMatchObject({ status: 403 });
    expect(state).toEqual([
      { op: 'get', owner: { run: RUN } },
      { op: 'set', owner: { run: RUN }, input: { patch: cwd, clear: ['old'], version: 3 } },
      { op: 'set', owner: { run: RUN }, input: { patch: cwd, clear: [] } },
    ]);
    expect(await handlers.setting(linkPayload({ run: RUN, setting: QualifiedName.parse('fs/shell') }, FS))).toEqual({});
    await handlers.attach(linkPayload({ run: RUN, item: { link: { url: 'https://example.com', title: 'x' } } }, FS));
    expect(attached).toEqual([{ run: RUN, part: { type: 'link', link: { url: 'https://example.com', title: 'x' } } }]);
    const uploaded = await handlers.upload(linkPayload({ upload: 'u', chunk: Buffer.from('hi').toString('base64'), last: true, mime: 'text/plain' }, FS));
    expect(uploaded.ref?.size).toBe(2);
    expect(content.stored.size).toBe(1);
    if (uploaded.ref === undefined) { throw new Error('no upload'); }
    expect(await handlers.content(linkPayload({ ref: uploaded.ref, offset: 0, length: 2 }, SHOP))).toEqual({ chunk: Buffer.from('hi').toString('base64') });
    types['shop/Price'] = {
      name: QualifiedName.parse('shop/Price'), system: SystemName.parse('shop'), description: '', def: { name: 'obj', props: {} }, display: { label: 'Price' }, references: [], updatedAt: 0,
    };
    const found = await handlers.types(linkPayload({ names: [QualifiedName.parse('shop/Price'), QualifiedName.parse('shop/Gone')] }, FS));
    expect(found.types.map((t) => t.name)).toEqual(['shop/Price']);
    expect(found.missing).toEqual(['shop/Gone']);
  });
});

describe('named types', () => {
  it('returns the definitions in dependency order with the names it doesn\'t know', async () => {
    const { services: s, types } = await services();
    const record = (name: string): TypeRecord => ({
      name: QualifiedName.parse(name), system: SystemName.parse('shop'), description: name, def: { name: 'obj', props: {} }, display: { label: name }, references: [], updatedAt: 0,
    });
    types['shop/Price'] = record('shop/Price');
    types['shop/Product'] = record('shop/Product');
    const found = await s.types(SHOP, [QualifiedName.parse('shop/Price'), QualifiedName.parse('shop/Product'), QualifiedName.parse('shop/Gone')]);
    expect(found.types.map((t) => t.name)).toEqual(['shop/Price', 'shop/Product']);
    expect(found.missing).toEqual(['shop/Gone']);
  });

  it("answers as the run's person when a run is named, else as the system, and refuses another system's run", async () => {
    const SYSTEM_ACTOR = ActorId.parse('act_fs');
    const { services: s, types, store: opened } = await services({ access: (actor) => Promise.resolve({ seesType: (type) => actor === SYSTEM_ACTOR || type.system !== 'vault', seesFn: () => true }) });
    await opened.table('systems').put({ name: FS.system, description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '1', manifestHash: '', actor: SYSTEM_ACTOR });
    types['vault/Secret'] = { name: QualifiedName.parse('vault/Secret'), system: SystemName.parse('vault'), description: '', def: { name: 'obj', props: {} }, display: { label: 'Secret' }, references: [], updatedAt: 0 };
    await opened.table('runs').update(RUN, { status: 'running' });
    const names = [QualifiedName.parse('vault/Secret')];
    expect((await s.types(FS, names)).types.map((t) => t.name)).toEqual(['vault/Secret']);
    expect(await s.types(FS, names, RUN)).toEqual({ types: [], missing: ['vault/Secret'] });
    await expect(s.types(SHOP, names, RUN)).rejects.toMatchObject({ status: 403 });
    await expect(s.content(SHOP, { ref: ref('ab', 1), offset: 0, length: 1, run: RUN })).rejects.toMatchObject({ status: 403 });
  });
});
