/**
 * Chats in and out through the web API, on a real store and content store: importing an uploaded ChatGPT or Claude
 * export as archived chats in a folder (once: importing it again skips them), what an imported chat holds, exporting a
 * chat as Markdown and JSON (with its runs and files), several as a zip with their files, a chat shared with a member
 * with its cost as its status bar gives it, and the refusals: a chat the person can't see, an upload that isn't theirs, a
 * file that isn't an export.
 */
import JSZip from 'jszip';
import {
  CHAT_EXPORT_KIND, ChatExport, mintId, QualifiedName, SystemName,
  type ActorId, type ChatMessage, type FnRecord, type Run, type Session, type SessionId, type Tokens,
} from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { AGENT_KIND } from '../../execution/index.ts';
import { participantOf } from '../../chat/support.ts';
import type { HubStore } from '../../store/index.ts';
import { chatgptExport, claudeExport } from '../../chat/transfer/testing.ts';
import { ScryptHasher } from '../hash.ts';
import { rig, severalPeople, testSettings, webRig, type Rig, type WebRig } from '../testing/rig.ts';

const AGENT_FN = QualifiedName.parse('hub/chat');

/** A record with only the fields the code under test reads. */
function partial<T>(fields: Partial<T>): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only the given fields are read
  return fields as T;
}

/** A hub whose chat sessions are read from its real store (as the chat module does), with the admin signed in; `people`: members may sign in too. */
async function signedIn(people = false) {
  const box: { store?: HubStore } = {};
  const r = await rig({
    catalog: { fn: (name) => Promise.resolve(name === AGENT_FN ? partial<FnRecord>({ name, decl: partial<FnRecord['decl']>({ kind: AGENT_KIND, description: 'The chat agent.' }) }) : undefined) },
    chat: {
      sessions: {
        get: async (id, viewer) => {
          const row = await box.store?.table('sessions').get(id);
          return row !== undefined && participantOf(row, viewer) !== undefined ? row : undefined;
        },
      },
    },
  }, testSettings(), people ? { capabilities: severalPeople() } : {});
  box.store = r.store;
  const web = await webRig(r);
  const tokens = await web.admin();
  return { r, web, as: web.as(tokens), me: tokens.user.id };
}

/** Upload bytes as the signed-in person, as the browser does. */
async function upload(r: Rig, web: WebRig, as: ReturnType<WebRig['as']>, name: string, mime: string, bytes: Uint8Array) {
  const presigned = await web.client.call('upload', { name, mime, size: bytes.length }, as);
  await r.files.put(`uploads/${presigned.upload}`, bytes);
  return web.client.call('uploaded', { upload: presigned.upload }, as);
}

const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

/** A person's own chat with a fn call, a file and a cite in it, made the way the chat makes one. */
async function ownChat(r: Rig, me: ActorId, title = 'Trip plan'): Promise<{ session: Session; run: Run }> {
  const id: SessionId = mintId('session');
  const agent = mintId('actor');
  await r.store.table('actors').insert({ id: agent, kind: 'agent', fn: AGENT_FN, name: 'Chat', about: '', createdAt: 1, disabled: false });
  const session = await r.store.table('sessions').insert({
    id, title, owner: me, agent: AGENT_FN, systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 1_000, updatedAt: 3_000, archived: false,
    participants: [{ actor: me, role: 'owner', notify: 'all', joinedAt: 1_000 }, { actor: agent, role: 'agent', notify: 'none', joinedAt: 1_000 }],
  });
  const turn = mintId('turn');
  const runId = mintId('run');
  const file = await r.api.content.put(new TextEncoder().encode('day 1: Lisbon'), 'text/plain');
  const run = await r.store.table('runs').insert(partial<Run>({
    id: runId, fn: QualifiedName.parse('fs/read'), fnVersion: '1', kind: QualifiedName.parse('hub/native'), system: SystemName.parse('fs'), root: runId, turn, session: id, key: 'k', actor: me, caller: agent,
    args: { path: 'notes.md' }, status: 'done', outcome: { status: 'done', result: { text: 'Lisbon' } }, allowed: { cancel: false, pause: false, background: false }, cost: 0.001, totalCost: 0.001,
    priority: 'normal', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 2_100, endedAt: 2_200,
  }));
  const messages: ChatMessage[] = [
    { id: mintId('message'), session: id, turn, author: me, role: 'user', parts: [{ type: 'text', text: 'Plan my trip, see ' }, { type: 'file', ref: file, name: 'notes.md' }], runs: [], status: 'done', replyAll: false, answerers: [agent], createdAt: 2_000 },
    {
      id: mintId('message'), session: id, turn, author: agent, role: 'assistant', runs: [runId], status: 'done', replyAll: false, answerers: [], createdAt: 2_500,
      parts: [{ type: 'reasoning', text: 'secret thoughts' }, { type: 'call', run: runId, fn: QualifiedName.parse('fs/read') }, { type: 'text', text: 'Day one is Lisbon\ue0001\ue001.' }, { type: 'told', kind: 'brief', title: 'Hidden', text: 'hidden from the chat' }],
      citations: [{ index: 1, number: 1, tool: runId, path: 'text', note: 'the notes say so', fn: QualifiedName.parse('fs/read') }],
    },
    { id: mintId('message'), session: id, turn: mintId('turn'), author: me, role: 'note', parts: [{ type: 'text', text: 'The last turn was undone.' }], runs: [], status: 'done', replyAll: false, answerers: [], createdAt: 2_900 },
  ];
  await r.store.table('messages').putAll(messages);
  return { session, run };
}

describe('importing chats', () => {
  it('imports a ChatGPT export as archived chats in a folder, each continuable, and skips them the second time', async () => {
    const { r, web, as, me } = await signedIn();
    const file = await upload(r, web, as, 'conversations.json', 'application/json', json(chatgptExport()));
    const result = await web.client.call('chatImport', { file }, as);
    expect(result).toMatchObject({ source: 'chatgpt', found: 2, imported: 2, skipped: 0, empty: 0, problems: [], folder: 'From ChatGPT', archived: true });
    const sessions = (await r.store.table('sessions').find({ where: { owner: me }, order: [['createdAt', 'asc']], limit: 10 })).items;
    expect(sessions.map((s) => [s.title, s.imported, s.folder, s.archived])).toEqual([
      ['Tomato garden plan', 'chatgpt:c-tomato', 'From ChatGPT', true],
      ['What plant is this leaf from?', 'chatgpt:c-photo', 'From ChatGPT', true],
    ]);
    const tomato = sessions[0];
    if (tomato === undefined) throw new Error('no chat');
    expect(result.newest).toBe(sessions[1]?.id);
    // the conversation's own times; the agent answers in it, and the transcript is the conversation so far
    expect(tomato).toMatchObject({ agent: AGENT_FN, owner: me, createdAt: 1_709_460_000_000, updatedAt: 1_709_460_400_000, status: 'idle' });
    expect(tomato.participants.map((p) => p.role)).toEqual(['owner', 'agent']);
    expect(tomato.transcript.map((m) => [m.role, m.content])).toEqual([
      ['user', 'How far apart should I plant tomatoes?'], ['assistant', 'About 60 cm apart, in rows 1 m apart.'],
      ['user', 'What is the weather in Lisbon this week?'], ['assistant', 'Sunny all week , around 20 °C.'],
      ['user', 'Thanks!'], ['assistant', 'You\'re welcome.'],
    ]);
    const messages = (await r.store.table('messages').find({ where: { session: tomato.id }, order: [['createdAt', 'asc']], limit: 20 })).items;
    expect(messages[0]).toMatchObject({ role: 'note', parts: [{ type: 'text', text: 'Imported from ChatGPT on 2027-01-15. The conversation started 2024-03-03.' }] });
    expect(messages.slice(1).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    // each exchange is one turn; its answer is the agent's, with the thoughts as reasoning
    expect(messages[1]?.turn).toBe(messages[2]?.turn);
    expect(messages[3]?.turn).not.toBe(messages[1]?.turn);
    expect(messages[2]?.author).toBe('act_agent.hub/chat');
    expect(messages[4]?.parts).toEqual([{ type: 'reasoning', text: 'Reading the forecast\nIt says sunny all week.' }, { type: 'text', text: 'Sunny all week , around 20 °C.' }]);
    expect(await r.store.table('actors').get(messages[2]?.author ?? mintId('actor'))).toMatchObject({ kind: 'agent', name: 'Chat' });
    // the photo's message names its file
    const photo = (await r.store.table('messages').find({ where: { session: sessions[1]?.id ?? tomato.id, role: 'user' }, limit: 1 })).items[0];
    expect(photo?.parts).toEqual([{ type: 'text', text: 'What plant is this leaf from?\n\n[Attached: leaf.jpg]' }]);
    // again: nothing new
    expect(await web.client.call('chatImport', { file }, as)).toMatchObject({ found: 2, imported: 0, skipped: 2 });
    expect(await r.store.table('sessions').count({ owner: me })).toBe(2);
  });

  it('imports a zipped Claude export into a folder the person names, not archived, leaving out what has nothing said', async () => {
    const { r, web, as, me } = await signedIn();
    const zip = new JSZip();
    zip.file('conversations.json', JSON.stringify(claudeExport()));
    zip.file('users.json', '[]');
    const file = await upload(r, web, as, 'data.zip', 'application/zip', await zip.generateAsync({ type: 'uint8array' }));
    expect(await web.client.call('chatImport', { file, folder: 'Old Claude', archive: false }, as)).toMatchObject({ source: 'claude', found: 2, imported: 1, empty: 1, folder: 'Old Claude', archived: false });
    const [budget] = (await r.store.table('sessions').find({ where: { owner: me }, limit: 5 })).items;
    expect(budget).toMatchObject({ title: 'Monthly budget', folder: 'Old Claude', archived: false, imported: 'claude:k-budget' });
  });

  it('refuses a file that isn\'t an export, and bytes that aren\'t on the hub', async () => {
    const { r, web, as } = await signedIn();
    const file = await upload(r, web, as, 'notes.json', 'application/json', json({ hello: 'world' }));
    await expect(web.client.call('chatImport', { file }, as)).rejects.toMatchObject({ status: 422, code: 'IMPORT_REFUSED' });
    // bytes that aren't on the hub
    await expect(web.client.call('chatImport', { file: { hash: 'f'.repeat(64), size: 10, mime: 'application/json' } }, as)).rejects.toMatchObject({ status: 404, code: 'CONTENT_NOT_FOUND' });
  });
});

describe('exporting chats', () => {
  it('exports a chat as Markdown: who said what and when, files, fn calls and cites, without what the chat hides', async () => {
    const { r, web, as, me } = await signedIn();
    const { session } = await ownChat(r, me);
    const file = await web.client.call('chatExport', { session: session.id }, as);
    expect(file).toMatchObject({ name: 'Trip plan.md', mime: 'text/markdown', messages: 3 });
    expect(file.text).toContain('# Trip plan\n\nExported from fnloom on 2027-01-15');
    expect(file.text).toContain('### Admin · 1970-01-01 00:00 UTC\n\nPlan my trip, see\n\n- Attached: `notes.md` (13 B)');
    expect(file.text).toContain('### Chat · 1970-01-01 00:00 UTC\n\nDay one is Lisbon[1].\n\n- Used `fs/read` (done)\n\n[1] `fs/read` text: the notes say so');
    expect(file.text).toContain('*The last turn was undone.*');
    expect(file.text).not.toContain('secret thoughts');
    expect(file.text).not.toContain('hidden from the chat');
  });

  it('exports a chat as lossless JSON with its people, runs and history, which imports as the same chat again', async () => {
    const { r, web, as, me } = await signedIn();
    const { session, run } = await ownChat(r, me);
    const file = await web.client.call('chatExport', { session: session.id, format: 'json' }, as);
    expect(file).toMatchObject({ name: 'Trip plan.json', mime: 'application/json' });
    const exported = ChatExport.parse(JSON.parse(file.text));
    expect(exported).toMatchObject({ kind: CHAT_EXPORT_KIND, version: 2, chat: { id: session.id, title: 'Trip plan', owner: me, archived: false } });
    expect(exported.people.map((p) => [p.name, p.role])).toEqual([['Admin', 'owner'], ['Chat', 'agent']]);
    expect(exported.messages).toHaveLength(3);
    expect(exported.messages[1]?.parts.map((p) => p.type)).toEqual(['reasoning', 'call', 'text', 'told']);
    expect(exported.runs).toEqual([{ id: run.id, fn: 'fs/read', status: 'done', args: { path: 'notes.md' }, outcome: { status: 'done', result: { text: 'Lisbon' } }, cost: 0.001, totalCost: 0.001, createdAt: 2_100, endedAt: 2_200 }]);
    expect(exported.exportedBy).toBe(me);
    expect(exported.history?.runs.map((r) => r.id)).toEqual([run.id]);
    expect(exported.history?.files.map((f) => f.name)).toEqual(['notes.md']);
    // and back in: the same chat, under fresh ids, its run a card of its own
    const back = await upload(r, web, as, 'Trip plan.json', 'application/json', new TextEncoder().encode(file.text));
    const result = await web.client.call('chatImport', { file: back }, as);
    expect(result).toMatchObject({ source: 'fnloom', imported: 1, folder: 'Imported' });
    const copy = await r.store.table('sessions').get(result.newest ?? session.id);
    expect(copy).toMatchObject({ title: 'Trip plan', imported: `fnloom:${session.id}`, owner: me, archived: true, folder: 'Imported' });
    const copied = (await r.store.table('messages').find({ where: { session: copy?.id ?? session.id }, order: [['createdAt', 'asc']], limit: 10 })).items;
    expect(copied.map((m) => m.parts.map((p) => p.type))).toEqual([['text', 'file'], ['reasoning', 'call', 'text', 'told'], ['text']]);
    const call = copied[1]?.parts[1];
    expect(call?.type === 'call' && call.run !== run.id).toBe(true);
    const copiedRun = call?.type === 'call' ? await r.store.table('runs').get(call.run) : undefined;
    expect(copiedRun).toMatchObject({ fn: 'fs/read', status: 'done', session: copy?.id, cost: 0.001, outcome: { status: 'done', result: { text: 'Lisbon' } } });
  });

  it('zips chats with their files, the Markdown linking to them', async () => {
    const { r, web, as, me } = await signedIn();
    const { session } = await ownChat(r, me);
    await ownChat(r, me, 'Trip plan');
    const made = await web.client.call('chatsExport', { files: true }, as);
    expect(made).toMatchObject({ chats: 2, missingFiles: 0, mime: 'application/zip', url: containing('/_files?get=') });
    expect(made.name).toMatch(/^fnloom chats \d{4}-\d{2}-\d{2}\.zip$/);
    const zip = await JSZip.loadAsync(await r.api.content.read(made, 0, made.size));
    const names = Object.keys(zip.files).filter((n) => !zip.files[n]?.dir).sort();
    // the second chat of the same day and title gets its id
    expect(names.filter((n) => n.endsWith('.md') && !n.startsWith('files/'))).toHaveLength(2);
    expect(names).toContain('1970-01-01 Trip plan.md');
    expect(names.some((n) => n.startsWith('1970-01-01 Trip plan ses_') && n.endsWith('.json'))).toBe(true);
    const fileName = names.find((n) => n.startsWith('files/'));
    expect(fileName).toMatch(/^files\/[a-f0-9]{12}\/notes\.md$/);
    expect(await zip.file(fileName ?? '')?.async('string')).toBe('day 1: Lisbon');
    expect(await zip.file('1970-01-01 Trip plan.md')?.async('string')).toContain(`- Attached: [notes.md](<${fileName ?? ''}>) (13 B)`);
    // one chat, without files: named for it
    const one = await web.client.call('chatsExport', { sessions: [session.id] }, as);
    expect(one).toMatchObject({ chats: 1, name: 'Trip plan.zip' });
    const single = await JSZip.loadAsync(await r.api.content.read(one, 0, one.size));
    expect(Object.keys(single.files).sort()).toEqual(['1970-01-01 Trip plan.json', '1970-01-01 Trip plan.md']);
  });

  it('exports a chat shared with a member with its cost as its status bar gives it, worked out as the hub', async () => {
    const { r, web, me } = await signedIn(true);
    const { session, run } = await ownChat(r, me);
    // a member the admin shares the chat with
    const member = mintId('actor');
    await r.store.table('actors').insert({ id: member, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
    await r.store.table('credentials').insert({ user: member, kind: 'password', secretHash: await new ScryptHasher(10).hash('member password'), createdAt: 1 });
    await r.store.table('sessions').update(session.id, { participants: [...session.participants, { actor: member, role: 'viewer', notify: 'all', joinedAt: 1_500 }] });
    await r.store.table('sessionShares').put({ session: session.id, user: member, access: 'view', by: me, at: 1_500 });
    // the chat's one model call, its cost split by part: the admin's, never the member's
    const call = mintId('modelCall');
    await r.store.table('modelCalls').insert({
      id: call, provider: 'openrouter', model: 'test-model', session: session.id, run: run.id, cost: 0.004, status: 'done',
      sent: 0, received: 0, queued: 0, startedAt: 2_300, modality: 'chat', units: { modality: 'chat', input: 100, output: 20 },
    });
    await r.store.table('toolCostShares').put({
      id: `${call}:0`, modelCall: call, run: run.id, session: session.id, actor: me, model: 'test-model', iteration: 0, part: 'system',
      inputTokens: 100, cachedTokens: 0, outputTokens: 0, cost: 0.001, estimate: 100, scale: 1, method: 'scaled', at: 2_300,
    });
    const tokens: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });
    const as = web.as(tokens);
    const shown = await web.client.call('sessionCost', { session: session.id }, as);
    expect(shown.total).toBeCloseTo(0.004, 12);
    const file = await web.client.call('chatExport', { session: session.id, format: 'json' }, as);
    const exported = ChatExport.parse(JSON.parse(file.text));
    expect(exported.exportedBy).toBe(member);
    expect(exported.history?.costs[session.id]).toEqual(shown);
  });

  it('refuses a chat the person can\'t see, and says when there is nothing to export', async () => {
    const { r, web, as } = await signedIn();
    await expect(web.client.call('chatsExport', {}, as)).rejects.toMatchObject({ status: 404, code: 'NO_CHATS' });
    const stranger = mintId('actor');
    await r.store.table('actors').insert({ id: stranger, kind: 'user', name: 'Bo', about: '', email: 'bo@example.com', role: 'member', createdAt: 1, disabled: false });
    const { session } = await ownChat(r, stranger, 'Not yours');
    await expect(web.client.call('chatExport', { session: session.id }, as)).rejects.toMatchObject({ status: 404 });
    await expect(web.client.call('chatsExport', { sessions: [session.id] }, as)).rejects.toMatchObject({ status: 404 });
  });
});

const containing = (text: string): unknown => expect.stringContaining(text);
