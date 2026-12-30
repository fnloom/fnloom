/**
 * Files the hub keeps for people, on a hub started the real way with three signed-in people (an admin and two
 * members): an upload is its uploader's alone until they share it, by every endpoint a browser has. A file someone may
 * not see reads as missing.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError, client, wsTransport } from '@ayepi/core';
import { type ActorId, hubWebSpec, mintId, type HubWebSpec, QualifiedName, ResourceUri, type ResourceRecord, type ShareRule, SystemName, type UserEvent } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ScryptHasher } from '../api/hash.ts';
import { recordingPush, severalPeople, testSettings } from '../api/testing/rig.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, says } from '../execution/testing.ts';
import { memoryLog } from '../testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'fnloom-private-files-'));
const provider = new ScriptedProvider();
const PASSWORD = 'correct horse battery';
let running: RunningHub;

const api = () => client<HubWebSpec>({ baseUrl: `${running.url}/api`, manifest: hubWebSpec, validate: hubWebSpec });

/** A signed-in person: their id and the options their calls carry. */
interface Person { readonly id: ActorId; readonly access: string; readonly as: { headers: { authorization: string } } }
let admin: Person;
let ada: Person;
let bo: Person;

async function person(name: string, role: 'admin' | 'member'): Promise<Person> {
  const id = mintId('actor');
  const email = `${name.toLowerCase()}@example.com`;
  const { store } = running.services;
  await store.table('actors').insert({ id, kind: 'user', name, about: '', email, role, createdAt: 1, disabled: false });
  await store.table('credentials').insert({ user: id, kind: 'password', secretHash: await new ScryptHasher(10).hash(PASSWORD), createdAt: 1 });
  const tokens = await api().call('signIn', { email, password: PASSWORD });
  return { id, access: tokens.access, as: { headers: { authorization: `Bearer ${tokens.access}` } } };
}

/** Upload a text file the way a browser does: ask for a place, put the bytes there, say it is done, import it. */
async function upload(who: Person, name: string, text: string): Promise<ResourceRecord> {
  const bytes = new TextEncoder().encode(text);
  const { url, upload: id } = await api().call('upload', { name, mime: 'text/plain', size: bytes.length }, who.as);
  const put = await fetch(new URL(url, running.url), { method: 'PUT', body: bytes, headers: { 'content-type': 'text/plain' } });
  expect(put.status).toBeLessThan(300);
  const content = await api().call('uploaded', { upload: id }, who.as);
  return api().call('importResource', { content, name }, who.as);
}

const listed = async (who: Person): Promise<string[]> => (await api().call('browseResources', {}, who.as)).items.map((item) => item.uri);

/** How a call answers: its value's gist, or its refusal's status. */
async function answer(call: Promise<unknown>): Promise<number> {
  return call.then(() => 200, (error: unknown) => (error instanceof ApiError ? error.status : 500));
}

/** What each endpoint about a file answers someone, with whether the two lists of files name it. */
async function waysIn(who: Person, uri: ResourceUri): Promise<Record<string, number | boolean>> {
  const call = api();
  return {
    browsed: (await listed(who)).includes(uri),
    queried: (await call.call('browseResources', { query: {} }, who.as)).items.some((item) => item.uri === uri),
    picked: (await call.call('pick', { source: 'resource', text: '' }, who.as)).some((item) => item.value === uri),
    read: await answer(call.call('readResource', { uri, form: 'raw' }, who.as)),
    forms: await answer(call.call('resourceForms', { uri }, who.as)),
    download: await answer(call.call('downloadResource', { uri }, who.as)),
    context: await answer(call.call('contextFromResource', { uri }, who.as)),
    rename: await answer(call.call('renameResource', { uri, name: 'renamed.txt' }, who.as)),
    delete: await answer(call.call('deleteResource', { uri }, who.as)),
  };
}

/** Every way in closed: named in no list, and missing (404) wherever it is asked for by its URI. */
const CLOSED = { browsed: false, queried: false, picked: false, read: 404, forms: 404, download: 404, context: 404, rename: 404, delete: 404 };

beforeAll(async () => {
  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false, extensions: { loaded: [], capabilities: severalPeople() },
    keyMaker: { secret: () => 'k'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DATA: dir, FNLOOM_DB_FILE: join(dir, 'hub.db'), FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
      // a busy machine running the tests must not make the hub refuse the calls they check
      httpEnv: { ...base.httpEnv, FNLOOM_SHED_THRESHOLD: 60_000 },
    },
    modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: provider }, models: [TEST_MODEL] }) }),
  });
  admin = await person('Admin', 'admin');
  ada = await person('Ada', 'member');
  bo = await person('Bo', 'member');
}, 120_000);

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('an upload', () => {
  it('is its uploader\'s and the admins\' alone, by every endpoint; to anyone else it is missing', async () => {
    const { uri } = await upload(ada, 'salary.txt', 'Ada earns 10.');

    expect(await listed(ada)).toContain(uri);
    expect(await listed(admin)).toContain(uri);
    await expect(api().call('readResource', { uri, form: 'raw' }, ada.as)).resolves.toMatchObject({ text: 'Ada earns 10.' });
    await expect(api().call('readResource', { uri, form: 'raw' }, admin.as)).resolves.toMatchObject({ text: 'Ada earns 10.' });

    expect(await waysIn(bo, uri)).toEqual(CLOSED);
    expect(await listed(ada)).toContain(uri);
  });

  it('is seen by those its owner shares it with, who still can\'t rename or delete it, and by nobody else again after', async () => {
    const { uri } = await upload(ada, 'plan.txt', 'The plan.');
    const target = { kind: 'file', uri } as const;
    const share = (sharing: ShareRule, who: Person) => api().call('setAccess', { target, sharing }, who.as);
    // someone who may not see it can't ask who sees it, nor share it
    expect(await api().call('access', { targets: [target] }, bo.as)).toEqual([]);
    expect(await answer(share({ visibility: 'public', with: [] }, bo))).toBe(404);
    expect(await api().call('access', { targets: [target] }, ada.as)).toEqual([{ target, sharing: { owner: ada.id, visibility: 'private', with: [] }, editable: true }]);

    await share({ visibility: 'shared', with: [bo.id] }, ada);
    expect(await waysIn(bo, uri)).toEqual({ browsed: true, queried: true, picked: true, read: 200, forms: 200, download: 200, context: 200, rename: 403, delete: 403 });
    expect(await api().call('access', { targets: [target] }, bo.as)).toMatchObject([{ editable: false }]);
    expect(await answer(share({ visibility: 'public', with: [] }, bo))).toBe(403);

    await share({ visibility: 'private', with: [] }, ada);
    expect(await waysIn(bo, uri)).toEqual(CLOSED);
  });

  it('never shares its address with someone else\'s file of the same name, whatever either holds', async () => {
    const hers = await upload(ada, 'same.txt', 'The same words.');
    const his = await upload(bo, 'same.txt', 'The same words.');
    expect(his.uri).not.toBe(hers.uri);
    expect(his.owner).toBe(bo.id);
    expect((await upload(ada, 'same.txt', 'The same words.')).uri).toBe(hers.uri);
    expect(await listed(bo)).toContain(his.uri);
    expect(await listed(bo)).not.toContain(hers.uri);
  });

  it('is not handed over by its content\'s hash either', async () => {
    const { raw } = await upload(ada, 'hashed.txt', 'Known only by its hash.');
    if (raw === undefined) { throw new Error('no content'); }
    expect(await answer(api().call('importResource', { content: raw, name: 'mine.txt' }, bo.as))).toBe(404);
    expect(await answer(api().call('importResource', { content: raw, name: 'mine.txt' }, ada.as))).toBe(200);
  });
});

describe('a file sent in a chat', () => {
  it('is seen by the chat\'s people while it is shared with them, and no longer', async () => {
    const { id: session } = await api().call('createSession', { title: 'Files' }, ada.as);
    const kept = await upload(ada, 'sent.txt', 'Sent in a chat.');
    if (kept.raw === undefined) { throw new Error('no content'); }
    provider.script(says('Thanks.'));
    await api().call('send', { session, parts: [{ type: 'text', text: 'Look' }, { type: 'file', name: 'sent.txt', ref: kept.raw }], client: { timeZone: 'UTC', locale: 'en', now: Date.now() } }, ada.as);
    const other = await upload(ada, 'not-sent.txt', 'Never sent.');
    expect(await waysIn(bo, kept.uri)).toEqual(CLOSED);

    await api().call('shareSession', { session, user: bo.id, access: 'view' }, ada.as);
    expect(await waysIn(bo, kept.uri)).toMatchObject({ browsed: true, queried: true, picked: true, read: 200, download: 200, rename: 403, delete: 403 });
    expect(await waysIn(bo, other.uri)).toEqual(CLOSED);

    await api().call('shareSession', { session, user: bo.id, access: 'none' }, ada.as);
    expect(await waysIn(bo, kept.uri)).toEqual(CLOSED);
  });
});

describe('a file nobody can be named for', () => {
  it('is the admins\' alone', async () => {
    const { store } = running.services;
    const { owner: _owner, share: _share, source: _source, ...record } = await upload(ada, 'orphan.txt', 'From nowhere.');
    const uri = ResourceUri.parse('hub://resources/old/orphan.txt');
    await store.table('resources').put({ ...record, uri, stat: { ...record.stat, uri } });
    for (const member of [ada, bo]) { expect(await waysIn(member, uri)).toEqual(CLOSED); }
    expect(await waysIn(admin, uri)).toMatchObject({ browsed: true, read: 200 });
  });
});

describe('live events', () => {
  it('name a private fn\'s numbers only to its owner and the admins', async () => {
    const mine = QualifiedName.parse('hub/vault_list');
    const open = QualifiedName.parse('hub/vault_get');
    await running.services.access.own({ kind: 'fn', fn: mine }, ada.id, { visibility: 'private', with: [] });
    const heard = new Map<ActorId, UserEvent[]>();
    const sockets = [admin, ada, bo].map((who) => {
      const ws = wsTransport(`${running.url.replace('http', 'ws')}/ws?access_token=${encodeURIComponent(who.access)}`, { heartbeat: false });
      const sdk = client<HubWebSpec>({ baseUrl: `${running.url}/api`, manifest: hubWebSpec, ws, prefer: 'ws' });
      heard.set(who.id, []);
      sdk.on('user', { user: who.id }, (event) => { heard.get(who.id)?.push(event); });
      return ws;
    });
    try {
      // the subscriptions travel once the sockets are open
      await new Promise((resolve) => setTimeout(resolve, 300));
      const stats = { outcomes: { done: 1, 'invalid-input': 0, failed: 0, cancelled: 0 }, averageCost: 0.5, averageTime: 10, tokens: 3 };
      running.services.bus.publish('fn.stats', { fn: mine, system: SystemName.parse('hub'), stats });
      running.services.bus.publish('fn.stats', { fn: open, system: SystemName.parse('hub'), stats });
      const fnsOf = (who: Person) => (heard.get(who.id) ?? []).flatMap((event) => (event.type === 'fn' ? [event.fn] : []));
      for (let wait = 0; wait < 50 && [admin, ada, bo].some((who) => !fnsOf(who).includes(open)); wait++) { await new Promise((resolve) => setTimeout(resolve, 50)); }
      expect(fnsOf(bo)).toEqual([open]);
      expect(fnsOf(ada)).toEqual([mine, open]);
      expect(fnsOf(admin)).toEqual([mine, open]);
    } finally {
      for (const ws of sockets) { ws.close(); }
    }
  });
});
