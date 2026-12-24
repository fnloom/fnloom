/**
 * Who sees the files the hub keeps, over the store: a file's own sharing, and what its owner used it in (chats, shared
 * records, context items), asked both ways the hub asks it (one URI, and a whole list in SQL); and the data step that
 * gives files kept before all this their owners.
 */
import {
  ActorId, QualifiedName, RecordId, ResourceRecord, ResourceUri, SessionId, SystemName, TypeRecord, type Actor, type ChatMessage, type DataRecord, type ResourceSource, type Session, type ShareRule,
} from '@fnloom/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { StoreAccessService } from '../access/service.ts';
import { FixtureCatalog } from '../chat/testing.ts';
import { contextRecord } from '../contextor/testing.ts';
import { fillFileOwners } from '../store/file-owners.ts';
import type { StoreSql } from '../store/driver.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import { resourceVisible } from '../store/visibility.ts';
import { RecordingBus, testStore } from '../testing.ts';
import { FileOwners } from './ownership.ts';
import { filesHeld, filesNamed, filesOfMessage, filesShown, FileUses } from './uses.ts';

const HUB = ActorId.parse('act_hub');
const ADA = ActorId.parse('act_ada');
const BO = ActorId.parse('act_bo');
const CAL = ActorId.parse('act_cal');
const ROOT = ActorId.parse('act_root');
const BOT = ActorId.parse('act_bot');
const TEAM = ActorId.parse('act_team');
const PEOPLE = [ADA, BO, CAL];
const CHAT = SessionId.parse('ses_1');
const PLAN = QualifiedName.parse('artifacts/artifact');
const SHARED_PLAN = QualifiedName.parse('artifacts/shared_artifact');

const file = (path: string): ResourceUri => ResourceUri.parse(`hub://resources/${path}`);
const upload = (by: ActorId): ResourceSource => ({ from: 'upload', by });
const person = (id: ActorId, role: 'admin' | 'member'): Actor => ({ id, kind: 'user', name: id, email: `${id}@x`, role, about: '', createdAt: 0, disabled: false });

let store: HubStore;
let access: StoreAccessService;
let uses: FileUses;

beforeEach(async () => {
  store = await testStore();
  for (const actor of [person(ROOT, 'admin'), person(ADA, 'member'), person(BO, 'member'), person(CAL, 'member')]) { await store.table('actors').insert(actor); }
  await store.table('actors').insert({ id: BOT, kind: 'agent', name: 'Bot', about: '', createdAt: 0, disabled: false, fn: QualifiedName.parse('hub/chat') });
  await store.table('memberships').put({ group: TEAM, user: CAL, addedBy: ROOT, addedAt: 0 });
  access = new StoreAccessService({
    store, bus: new RecordingBus(), clock: () => 5, catalog: new FixtureCatalog(), hubActor: HUB, gate: () => Promise.resolve({ fn: () => undefined }), systemOf: () => undefined,
  });
  uses = new FileUses(store, () => 100);
});

/** Keep a file as a hub of now does (`shared` false: as one before owners did). */
async function keep(uri: ResourceUri, source: ResourceSource | undefined, options: { shared?: boolean; modifiedAt?: number } = {}): Promise<ResourceUri> {
  const sharing = options.shared === false ? {} : await new FileOwners(store).of(source);
  await store.table('resources').put(ResourceRecord.parse({
    uri, system: 'hub', stat: { uri, name: uri.split('/').at(-1), type: 'file', version: 'v1', modifiedAt: options.modifiedAt ?? 1 }, links: [], seenAt: 1, ...(source === undefined ? {} : { source }), ...sharing,
  }));
  return uri;
}

/** Who sees a file, asked by its URI and by a whole list, which must agree. */
async function seers(uri: ResourceUri): Promise<ActorId[]> {
  const out: ActorId[] = [];
  for (const actor of [...PEOPLE, ROOT]) {
    const scope = await access.scope(actor);
    const { viewer } = scope;
    if (viewer === undefined) { throw new Error('no viewer'); }
    const one = await scope.seesUri(uri);
    const { items } = await store.lists.find({ table: 'resources', fields: {}, filters: [], conditions: [{ sql: (dialect: StoreSql) => resourceVisible(dialect, viewer) }], sort: [], offset: 0, limit: 500, count: false });
    expect(items.some((row) => row.uri === uri), `${actor} lists ${uri}`).toBe(one);
    if (one) { out.push(actor); }
  }
  return out;
}

const session = (id: SessionId, extra: Partial<Session> = {}): Session => ({
  id, title: 't', owner: ADA, agent: QualifiedName.parse('hub/chat'), participants: [{ actor: ADA, role: 'owner', notify: 'all', joinedAt: 0 }], systems: 'all', tools: [], context: [], status: 'idle',
  transcript: [], createdAt: 0, updatedAt: 0, archived: false, ...extra,
});
const share = (id: SessionId, user: ActorId) => store.table('sessionShares').put({ session: id, user, access: 'view', by: ADA, at: 0 });
const message = (parts: ChatMessage['parts'], extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'msg_1', session: CHAT, turn: 'trn_1', author: ADA, role: 'user', parts, runs: [], status: 'done', replyAll: false, answerers: [], createdAt: 1, ...extra,
});

describe('a file\'s own sharing', () => {
  it('starts from where it came from', async () => {
    expect(await seers(await keep(file('uploads/a.txt'), upload(ADA)))).toEqual([ADA, ROOT]);
    expect(await seers(await keep(file('web/site/page'), { from: 'web', url: 'https://site.test', fetchedAt: 0, rendered: false }))).toEqual([ADA, BO, CAL, ROOT]);
    // kept by an agent or a system of its own accord: meant for everyone
    expect(await seers(await keep(file('uploads/b.txt'), upload(BOT)))).toEqual([ADA, BO, CAL, ROOT]);
    // nobody to name: the admins' alone
    expect(await seers(await keep(file('old/c.txt'), undefined))).toEqual([ROOT]);
    expect(await seers(await keep(file('runs/gone/d.txt'), { from: 'run', run: 'run_gone', fn: PLAN }))).toEqual([ROOT]);
  });

  it('answers the same for a row kept before files had owners, until the data step reaches it', async () => {
    const before = { shared: false };
    expect(await seers(await keep(file('uploads/a.txt'), upload(ADA), before))).toEqual([ADA, ROOT]);
    expect(await seers(await keep(file('web/site/page'), { from: 'web', url: 'https://site.test', fetchedAt: 0, rendered: false }, before))).toEqual([ADA, BO, CAL, ROOT]);
    expect(await seers(await keep(file('old/c.txt'), undefined, before))).toEqual([ROOT]);
  });

  it('is changed by its owner, for people, groups or everyone', async () => {
    const uri = await keep(file('uploads/a.txt'), upload(ADA));
    const set = async (rule: ShareRule) => access.set(ADA, { kind: 'file', uri }, rule);
    await set({ visibility: 'shared', with: [BO] });
    expect(await seers(uri)).toEqual([ADA, BO, ROOT]);
    await set({ visibility: 'shared', with: [TEAM] });
    expect(await seers(uri)).toEqual([ADA, CAL, ROOT]);
    await set({ visibility: 'public', with: [] });
    expect(await seers(uri)).toEqual([ADA, BO, CAL, ROOT]);
    await set({ visibility: 'private', with: [] });
    expect(await seers(uri)).toEqual([ADA, ROOT]);
  });

  it('is never widened by its folder: a root open to all still leaves a person\'s file theirs, and a narrowed one narrows open files', async () => {
    const hers = await keep(file('docs/a.txt'), upload(ADA));
    const open = await keep(file('docs/page'), { from: 'web', url: 'https://site.test', fetchedAt: 0, rendered: false });
    await access.own({ kind: 'root', uri: 'hub://resources/docs' }, BO, { visibility: 'private', with: [] });
    expect(await seers(hers)).toEqual([ADA, ROOT]);
    expect(await seers(open)).toEqual([BO, ROOT]);
  });
});

describe('a chat', () => {
  it('gives its readers the files its people sent, read and showed, a compare\'s and a subagent\'s too, while they are its readers', async () => {
    await store.table('sessions').insert(session(CHAT));
    await store.table('sessions').insert(session(SessionId.parse('ses_fork'), { forkOf: CHAT }));
    const [sent, read, forked, listed, bos] = [await keep(file('uploads/sent.png'), upload(ADA)), await keep(file('uploads/read.txt'), upload(ADA)), await keep(file('uploads/fork.txt'), upload(ADA)), await keep(file('uploads/listed.txt'), upload(ADA)), await keep(file('uploads/bo.txt'), upload(BO))];
    await uses.message(message([{ type: 'text', text: `see ${sent}, and ${bos}.` }]));
    await uses.inChat(CHAT, [read], ADA);
    await uses.inChat(SessionId.parse('ses_fork'), [forked], ADA);
    // an answer that only lists her files doesn't hand them over, and Ada naming Bo's gives her nothing
    await uses.message(message([{ type: 'text', text: `You have ${listed}` }], { role: 'assistant', author: BOT }));
    for (const uri of [sent, read, forked, listed]) { expect(await seers(uri)).toEqual([ADA, ROOT]); }
    await share(CHAT, BO);
    for (const uri of [sent, read, forked]) { expect(await seers(uri)).toEqual([ADA, BO, ROOT]); }
    expect(await seers(listed)).toEqual([ADA, ROOT]);
    expect(await seers(bos)).toEqual([BO, ROOT]);
    await store.table('sessionShares').remove({ session: CHAT, user: BO });
    for (const uri of [sent, read, forked]) { expect(await seers(uri)).toEqual([ADA, ROOT]); }
  });

  it('reads what a message names or shows', () => {
    const a = 'hub://resources/uploads/a.png';
    expect(filesNamed({ x: [`(${a})`, `${a}#Top.`] }).has(a)).toBe(true);
    // a record's note on where a picture came from doesn't hand over the original
    expect([...filesHeld({ file: 'hub://resources/images/1.png', note: `kept from ${a}` })]).toEqual(['hub://resources/images/1.png']);
    expect([...filesHeld({ source: `![pic](${a}) {"src":"hub://resources/c.png"}` })]).toEqual(expect.arrayContaining([a, 'hub://resources/c.png']));
    // a deck's or document's logo, and a slide's background, stand after their name
    expect(filesHeld({ source: `---\ntitle: x\nlogo: ${a}\n---\n` }).has(a)).toBe(true);
    expect(filesHeld({ source: `# One\n\n<!-- background: ${a} -->\n` }).has(a)).toBe(true);
    expect(filesHeld({ source: `See the logo: ${a}` }).has(a)).toBe(false);
    expect([...filesShown(`![pic](${a}) and [link](hub://resources/b.txt) <img src="hub://resources/c.png">`)]).toEqual([a, 'hub://resources/c.png']);
    expect([...filesOfMessage(message([{ type: 'text', text: `[link](${a})` }], { role: 'assistant' }))]).toEqual([]);
  });
});

describe('a stored record', () => {
  const record = (id: string, type: QualifiedName, value: DataRecord['value'], extra: Partial<DataRecord> = {}): DataRecord => ({ id: RecordId.parse(id), type, value, title: 't', version: 1, createdAt: 1, updatedAt: 10, updatedBy: ADA, ...extra });
  const type = (name: QualifiedName, owner: 'person' | 'shared', fields: readonly string[]) => TypeRecord.parse({
    name, system: SystemName.parse('artifacts'), description: 'x', display: { label: 'x' }, references: [], updatedAt: 1,
    def: { name: 'obj', props: Object.fromEntries(fields.map((field) => [field, { type: { name: 'text' } }])) },
    records: { shape: 'table', owner, search: { text: ['title'], embed: false } },
  });

  it('everyone sees gives them the files it names and was exported to; a person\'s own gives nobody anything', async () => {
    await store.table('types').insert(type(PLAN, 'person', ['title']));
    await store.table('types').insert(type(SHARED_PLAN, 'shared', ['title', 'sharedFrom']));
    const own = record('rec_own001', PLAN, { title: 'Plan' }, { owner: ADA });
    await store.table('records').put(own);
    const old = await keep(file('artifacts/rec_own001/plan-1.pdf'), upload(ADA), { modifiedAt: 5 });
    const now = await keep(file('artifacts/rec_own001/plan-2.pdf'), upload(ADA), { modifiedAt: 20 });
    const picture = await keep(file('uploads/pic.png'), upload(ADA));
    const bos = await keep(file('uploads/bo.png'), upload(BO));
    await uses.record(own);
    expect(await seers(now)).toEqual([ADA, ROOT]);

    const copy = record('rec_copy01', SHARED_PLAN, { title: 'Plan', sharedFrom: 'rec_own001', source: `![p](${picture}) ![b](${bos})` }, { updatedAt: 30 });
    await store.table('records').put(copy);
    await uses.record(copy);
    for (const uri of [now, picture]) { expect(await seers(uri)).toEqual([ADA, BO, CAL, ROOT]); }
    // an export of what it was before it was shared stays hers, and so does Bo's own picture his
    expect(await seers(old)).toEqual([ADA, ROOT]);
    expect(await seers(bos)).toEqual([BO, ROOT]);
    // exported again after it was shared, and the copy exported by a reader
    const later = await keep(file('artifacts/rec_own001/plan.docx'), upload(ADA), { modifiedAt: 40 });
    await uses.kept({ uri: later, owner: ADA }, undefined);
    expect(await seers(later)).toEqual([ADA, BO, CAL, ROOT]);
    const his = await keep(file('artifacts/rec_copy01/plan.docx'), upload(BO), { modifiedAt: 40 });
    await uses.kept({ uri: his, owner: BO }, undefined);
    expect(await seers(his)).toEqual([ADA, BO, CAL, ROOT]);

    // someone else naming her artifact as theirs gets nothing of it
    const claim = record('rec_claim1', SHARED_PLAN, { title: 'Mine', sharedFrom: 'rec_own001' }, { updatedBy: BO, updatedAt: 50 });
    await store.table('records').put(claim);
    await uses.record(claim);
    expect(await seers(old)).toEqual([ADA, ROOT]);

    await store.table('records').remove(copy.id);
    for (const uri of [now, picture, later]) { expect(await seers(uri)).toEqual([ADA, ROOT]); }
  });
});

describe('a context item', () => {
  it('shows its writer\'s pictures to whoever sees it, until it shows them no more', async () => {
    const uri = await keep(file('uploads/map.png'), upload(ADA));
    const item = contextRecord('hub/map', { description: 'Map', content: `![map](${uri})` });
    const open = { ...item, owner: ADA, createdBy: ADA, group: 'shared' };
    await store.table('context').put(open);
    await uses.context(open.name, open, BO);
    expect(await seers(uri)).toEqual([ADA, ROOT]);
    await uses.context(open.name, open, ADA);
    expect(await seers(uri)).toEqual([ADA, BO, CAL, ROOT]);
    await uses.context(open.name, { decl: { ...open.decl, content: 'no picture' } }, BO);
    expect(await seers(uri)).toEqual([ADA, ROOT]);
  });
});

describe('the data step', () => {
  it('gives files their owners and what shared chats use, once, and leaves a sharing that is there', async () => {
    const before = { shared: false };
    await store.table('sessions').insert(session(CHAT));
    await share(CHAT, BO);
    const sent = await keep(file('uploads/sent.txt'), upload(ADA), before);
    const hers = await keep(file('uploads/hers.txt'), upload(ADA), before);
    const page = await keep(file('web/site/page'), { from: 'web', url: 'https://site.test', fetchedAt: 0, rendered: false }, before);
    const lost = await keep(file('old/lost.txt'), undefined, before);
    const shared = await keep(file('uploads/shared.txt'), upload(ADA));
    await access.set(ADA, { kind: 'file', uri: shared }, { visibility: 'shared', with: [CAL] });
    await store.table('messages').insert(message([{ type: 'file', ref: { hash: 'a'.repeat(64), size: 1, mime: 'text/plain' }, name: 'sent.txt', uri: sent }]));

    expect(await fillFileOwners(store, () => 100)).toBe(4);
    const rows = await allRows(store.table('resources'));
    expect(rows.every((row) => row.share !== undefined)).toBe(true);
    expect(await seers(sent)).toEqual([ADA, BO, ROOT]);
    expect(await seers(hers)).toEqual([ADA, ROOT]);
    expect(await seers(page)).toEqual([ADA, BO, CAL, ROOT]);
    expect(await seers(lost)).toEqual([ROOT]);
    expect(await seers(shared)).toEqual([ADA, CAL, ROOT]);

    expect(await fillFileOwners(store, () => 200)).toBe(0);
    expect(await allRows(store.table('resources'))).toEqual(rows);
    expect(await allRows(store.table('fileUses'))).toMatchObject([{ uri: sent, kind: 'chat', holder: CHAT, by: ADA, at: 100 }]);
  });

  it('writes what shared chats use at the next start when the hub stopped before it had', async () => {
    await store.table('sessions').insert(session(CHAT));
    await share(CHAT, BO);
    const sent = await keep(file('uploads/sent.txt'), upload(ADA), { shared: false });
    const other = await keep(file('uploads/other.txt'), upload(ADA), { shared: false });
    await store.table('messages').insert(message([{ type: 'file', ref: { hash: 'a'.repeat(64), size: 1, mime: 'text/plain' }, name: 'sent.txt', uri: sent }]));

    // the clock is first read for a use: the hub stops there, with the owners written
    await expect(fillFileOwners(store, () => { throw new Error('stopped'); })).rejects.toThrow('stopped');
    expect(await allRows(store.table('fileUses'))).toEqual([]);
    for (const uri of [sent, other]) { expect(await seers(uri)).toEqual([ADA, ROOT]); }

    expect(await fillFileOwners(store, () => 100)).toBe(1);
    expect(await seers(sent)).toEqual([ADA, BO, ROOT]);
    expect(await seers(other)).toEqual([ADA, ROOT]);
    expect((await allRows(store.table('resources'))).every((row) => row.share !== undefined)).toBe(true);
    expect(await fillFileOwners(store, () => 200)).toBe(0);
  });
});
