/**
 * A fnloom chat exported as JSON (and as a zip with its files) and imported back is the same chat: on hubs started the
 * real way (`startHub`, every real module, a scripted model), a chat is made the way a person makes one (a picture
 * attached, the agent reasoning and calling fns, one asking first and approved, a subagent with its own chat, someone
 * the chat is shared with writing in it, a call declined, a table shown under an answer), exported, and imported into
 * a fresh hub and into the same hub. Everything the web's thread loads to draw a chat (the chat, its messages, every
 * run, each turn's run tree and its model calls, session state, the cost, the people and the models behind the
 * answers, what waits on the person, compactions, and the subagent's chat) is read from both and deep-compared, with
 * ids swapped for their place of first appearance (an import's ids are its own). Nothing runs again (no model is
 * called, no run starts) and nothing is charged (the fresh hub's ledger, model calls and spending stay empty).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { client } from '@ayepi/core';
import {
  ActorId, ChatExport, hubWebSpec, LlmInteractionId, mintId, PolicyId, QualifiedName,
  TurnId, type ApprovalId, type ContentRef, type HubWebSpec, type MessageId, type RunId, type SessionId,
} from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SETUP_FILE } from '../../api/auth.ts';
import { recordingPush, testSettings } from '../../api/testing/rig.ts';
import { memoryLog } from '../../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, calls, says } from '../../execution/testing.ts';
import type { RunningHub } from '../../boot/index.ts';
import { hubModules } from '../../boot/modules.ts';
import { startHub } from '../../boot/start.ts';

/** A hub of its own, with an admin signed in over the web API. */
interface TestHub {
  readonly running: RunningHub;
  readonly provider: ScriptedProvider;
  readonly api: ReturnType<typeof client<HubWebSpec>>;
  readonly headers: { authorization: string };
  readonly me: ActorId;
  readonly dir: string;
}

const CLIENT = { timeZone: 'UTC', locale: 'en', now: 0 };
/** A 1×1 PNG. */
const PNG = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));

async function hub(name: string, admin: string): Promise<TestHub> {
  const dir = mkdtempSync(join(tmpdir(), `fnloom-round-trip-${name}-`));
  const provider = new ScriptedProvider();
  const base = testSettings();
  const running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => 'k'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DATA: dir, FNLOOM_DB_FILE: ':memory:', FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
      authEnv: { ...base.authEnv, FNLOOM_ADMIN_EMAIL: undefined, FNLOOM_ADMIN_PASSWORD: undefined },
    },
    modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: provider }, models: [TEST_MODEL] }) }),
  });
  const api = client<HubWebSpec>({ baseUrl: `${running.url}/api`, manifest: hubWebSpec, validate: hubWebSpec });
  const tokens = await api.call('createAdmin', { email: `${admin.toLowerCase()}@example.com`, name: admin, password: 'correct horse battery', setup: readFileSync(join(dir, SETUP_FILE), 'utf8') });
  return { running, provider, api, headers: { authorization: `Bearer ${tokens.access}` }, me: tokens.user.id, dir };
}

async function until(what: string, done: () => Promise<boolean>, tries = 2_000): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Upload bytes as the hub's admin, as the browser does. */
async function upload(h: TestHub, name: string, mime: string, bytes: Uint8Array): Promise<ContentRef> {
  const { url, upload: id } = await h.api.call('upload', { name, mime, size: bytes.length }, { headers: h.headers });
  const put = await fetch(new URL(url, h.running.url), { method: 'PUT', body: new Blob([new Uint8Array(bytes)], { type: mime }), headers: { 'content-type': mime } });
  expect(put.ok).toBe(true);
  return h.api.call('uploaded', { upload: id }, { headers: h.headers });
}

let a: TestHub;
let b: TestHub;
let chat: SessionId;
const BO = ActorId.parse(mintId('actor'));

/** Wait until a turn has settled. */
async function settled(h: TestHub, turn: TurnId): Promise<void> {
  await until('the turn to settle', async () => (await h.running.services.store.table('turns').get(turn))?.status !== 'running');
}

/** Answer the approval a fn's run in a turn waits on. */
async function answer(h: TestHub, turn: TurnId, approve: boolean): Promise<void> {
  const { store, execution } = h.running.services;
  let found: { id: ApprovalId } | undefined;
  await until('the approval', async () => {
    const runs = (await store.table('runs').find({ where: { turn }, limit: 50 })).items.map((r) => r.id);
    found = (await store.table('approvals').find({ where: { status: 'pending', run: { in: runs } }, limit: 1 })).items[0];
    return found !== undefined;
  });
  if (found === undefined) throw new Error('no approval');
  await execution.policies.answer(found.id, { by: a.me, approve, remember: 'once', ...(approve ? {} : { reason: 'Not now.' }) });
}

/** Make the rich chat on hub A, the way a person and the agent make one. */
async function richChat(): Promise<SessionId> {
  const { store, chat: chats } = a.running.services;
  await store.table('actors').insert({ id: BO, kind: 'user', name: 'Bo', about: '', email: 'bo@example.com', role: 'member', createdAt: 1, disabled: false });
  await store.table('policies').insert({
    id: PolicyId.parse(mintId('policy')), description: 'ask before run_status', subject: { everyone: true }, target: { fn: QualifiedName.parse('hub/run_status') },
    decision: { effect: 'ask', approver: { by: 'turn-user' } }, priority: 5, createdBy: a.me, createdAt: 1,
  });
  const id = (await chats.sessions.create({ owner: a.me, title: 'Garden plan' })).id;
  await chats.sessions.share(id, BO, 'send', a.me);
  const picture = await upload(a, 'leaf.png', 'image/png', PNG);

  // a picture, reasoning, a call that asks first (approved), then the answer
  a.provider.script([{ reasoning: { content: 'The person wants the run checked first.' } }, ...calls([['hub__run_status', { run: 'run_garden' }]])], says('The run is not on this hub, and the leaf is basil.'));
  const first = await chats.turns.send({ session: id, author: a.me, parts: [{ type: 'text', text: 'What leaf is this? Check run_garden first.' }, { type: 'file', ref: picture, name: 'leaf.png' }], client: CLIENT });
  await answer(a, first.turn, true);
  await settled(a, first.turn);

  // a subagent with a chat of its own
  a.provider.script(calls([['hub__subagent', { command: 'Find when to plant basil.' }]]), says('Plant basil after the last frost.'), says('The helper says: after the last frost.'));
  const second = await chats.turns.send({ session: id, author: a.me, parts: [{ type: 'text', text: 'When should I plant it? Ask a helper.' }], client: CLIENT });
  await settled(a, second.turn);

  // someone it is shared with writes
  a.provider.script(says('Hi Bo, it is basil.'));
  const third = await chats.turns.send({ session: id, author: BO, parts: [{ type: 'text', text: 'Bo here: is it basil?' }], client: CLIENT });
  await settled(a, third.turn);

  // a call declined
  a.provider.script(calls([['hub__run_status', { run: 'run_other' }]]), says('All right, I left it.'));
  const fourth = await chats.turns.send({ session: id, author: a.me, parts: [{ type: 'text', text: 'Check run_other too.' }], client: CLIENT });
  await answer(a, fourth.turn, false);
  await settled(a, fourth.turn);

  // a table shown under the last answer (a widget the web draws)
  const messages = (await store.table('messages').find({ where: { session: id, role: 'assistant' }, order: [['createdAt', 'desc']], limit: 1 })).items;
  const last = messages[0];
  if (last === undefined) throw new Error('no answer');
  await store.table('messages').update(last.id, {
    parts: [...last.parts, { type: 'attachment', attachment: QualifiedName.parse('hub/result'), title: 'Beds', data: { columns: [{ key: 'bed', label: 'Bed' }, { key: 'plant', label: 'Plant' }], rows: [{ bed: 'North', plant: 'Basil' }, { bed: 'South', plant: 'Tomato' }] } }],
  });
  return id;
}

beforeAll(async () => {
  // the same person on another hub: Ada there too, under an id of that hub's
  [a, b] = await Promise.all([hub('a', 'Ada'), hub('b', 'Ada')]);
  chat = await richChat();
}, 180_000);

afterAll(async () => {
  await Promise.all([a.running.stop(), b.running.stop()]);
  for (const h of [a, b]) rmSync(h.dir, { recursive: true, force: true });
});

/** A matcher, typed as the value it stands for is not. */
const containing = (text: string): unknown => expect.stringContaining(text);

/** A value with every id (`<prefix>_<letters and digits>`), resource uri and content hash swapped for its place of first appearance. */
function canonical(value: unknown): unknown {
  const seen = new Map<string, string>();
  const swap = (token: string, kind: string): string => {
    let name = seen.get(token);
    if (name === undefined) { name = `<${kind}${String(seen.size)}>`; seen.set(token, name); }
    return name;
  };
  const text = JSON.stringify(value)
    .replace(/hub:\/\/[^"\\]+/g, (uri) => swap(uri, 'uri'))
    .replace(/(?<![A-Za-z0-9_])(run|trn|ses|msg|apr|hcl|llm|cmp|dlv|act|mdl)_[a-z0-9]{20}(?![A-Za-z0-9])/g, (id, prefix: string) => swap(id, prefix));
  return JSON.parse(text);
}

/** Everything the web's thread loads to draw a chat, as the hub serves it to its owner. */
async function threadView(h: TestHub, session: SessionId) {
  const as = { headers: h.headers };
  const call = h.api.call.bind(h.api);
  const record = await call('session', { session }, as);
  // what an import sets by design: where it is filed, that it is archived and where it came from
  // (and how far the message index has read it, which it reads afresh)
  const { folder: _folder, archived: _archived, imported: _imported, importedView: _view, messagesIndexed: _indexed, ...shown } = record;
  const messages = [...(await call('messages', { session, limit: 200 }, as)).items].reverse();
  const runIds = [...new Set(messages.flatMap((m) => [...m.runs, ...m.parts.flatMap((p) => (p.type === 'call' || p.type === 'invocation' ? [p.run] : []))]))];
  const runs = await Promise.all(runIds.map((run) => call('run', { run }, as)));
  const turns = [...new Set(messages.map((m) => m.turn))];
  const trees = await Promise.all(turns.map((turn) => call('tree', { turn }, as).catch((error: unknown) => ({ none: String(error) }))));
  const llmIds = [...JSON.stringify(trees).matchAll(/"(llm_[A-Za-z0-9]+)"/g)].map((m) => m[1] ?? '');
  // each call's link to the hub's spend record isn't imported (by design: an import charges nothing); the web never shows it
  const llmCalls = (await Promise.all([...new Set(llmIds)].map((id) => call('llmCall', { id: LlmInteractionId.parse(id) }, as)))).map(({ modelCall: _modelCall, ...shown }) => shown);
  const states = await Promise.all(runIds.map((run: RunId) => call('state', { run }, as)));
  const answers: MessageId[] = messages.filter((m) => m.role === 'assistant').map((m) => m.id);
  const [people, cost, found, model, waiting, compactions, controls] = await Promise.all([
    call('sessionPeople', { session }, as), call('sessionCost', { session }, as), call('answerModels', { session, messages: answers }, as),
    call('chatModel', { session }, as), call('waiting', { session }, as), call('compactions', { session }, as), call('controls', { session }, as),
  ]);
  // the models behind each answer, in the thread's order (the web looks each up by its message)
  const models = { ...found, answers: [...found.answers].sort((x, y) => answers.indexOf(x.message) - answers.indexOf(y.message)) };
  return { session: shown, messages, runs, trees, llmCalls, states, people, cost, models, model, waiting, compactions, controls };
}

/** The subagent chats a chat's runs started. */
async function subagentChats(h: TestHub, session: SessionId): Promise<SessionId[]> {
  const runs = (await h.running.services.store.table('runs').find({ where: { session, fn: QualifiedName.parse('hub/subagent') }, limit: 10 })).items;
  const chats = await Promise.all(runs.map(async (run) => (await h.running.services.store.table('sessions').find({ where: { subagentOf: run.id }, limit: 1 })).items[0]?.id));
  return chats.filter((id): id is SessionId => id !== undefined);
}

describe('a chat exported and imported back', () => {
  it('is the same chat on a fresh hub: every message, run, approval, model call, subagent, file, widget, person and cost, as history only', async () => {
    const as = { headers: a.headers };
    const made = await a.api.call('chatsExport', { sessions: [chat], files: true }, as);
    const zip = await a.running.services.api.content.read(made, 0, made.size);
    const opened = await JSZip.loadAsync(zip);
    const jsonName = Object.keys(opened.files).find((n) => n.endsWith('.json'));
    const exported = ChatExport.parse(JSON.parse(await opened.file(jsonName ?? '')?.async('string') ?? '{}'));
    expect(exported.version).toBe(2);
    expect(exported.history?.sessions).toHaveLength(1);
    expect(exported.history?.files.some((f) => f.ref.mime === 'image/png')).toBe(true);
    expect(Object.keys(opened.files).some((n) => n.startsWith('files/') && n.endsWith('leaf.png'))).toBe(true);

    const requests = b.provider.requests.length;
    const file = await upload(b, made.name, 'application/zip', zip);
    const result = await b.api.call('chatImport', { file }, { headers: b.headers });
    expect(result).toMatchObject({ source: 'fnloom', imported: 1, problems: [], archived: true, folder: 'Imported' });
    const copy = result.newest;
    if (copy === undefined) throw new Error('nothing imported');

    // the same chat, as the web draws it
    const original = await threadView(a, chat);
    const imported = await threadView(b, copy);
    expect(canonical(imported)).toEqual(canonical(original));
    // the people as they were: the importer is the owner, Bo keeps his name (under an id no one signs in as)
    expect(imported.people).toEqual([
      { actor: b.me, role: 'owner', name: 'Ada', email: 'ada@example.com' },
      { actor: 'act_agent.hub/chat', role: 'agent', name: 'Chat' },
      expect.objectContaining({ role: 'member', name: 'Bo', email: 'bo@example.com' }),
    ]);
    const bo = imported.people.find((p) => p.name === 'Bo');
    expect(await b.running.services.store.table('actors').get(bo?.actor ?? BO)).toBeUndefined();
    // its subagent's chat too
    const [subA] = await subagentChats(a, chat);
    const [subB] = await subagentChats(b, copy);
    if (subA === undefined || subB === undefined) throw new Error('no subagent chat');
    expect(canonical(await threadView(b, subB))).toEqual(canonical(await threadView(a, subA)));

    // history only: no model was asked, nothing runs, nothing waits, nothing was charged here
    expect(b.provider.requests.length).toBe(requests);
    const { store } = b.running.services;
    expect(await store.table('runs').count({ status: { in: ['queued', 'running', 'awaiting-approval', 'waiting', 'paused'] } })).toBe(0);
    expect(await store.table('ledger').count({})).toBe(0);
    expect(await store.table('modelCalls').count({})).toBe(0);
    const spending = await b.api.call('spending', { by: 'chat', period: 'all' }, { headers: b.headers });
    expect(spending.total).toBe(0);
    expect(imported.cost.total).toBeGreaterThan(0);
    // and no run can be undone again
    expect((await store.table('runs').find({ where: { session: copy }, limit: 100 })).items.every((run) => run.undo === undefined && run.resume === undefined)).toBe(true);
  });

  it('is the same chat imported into the hub it came from, under ids of its own, and the original is untouched', async () => {
    const as = { headers: a.headers };
    const before = await threadView(a, chat);
    const file = await a.api.call('chatExport', { session: chat, format: 'json' }, as);
    const back = await upload(a, file.name, file.mime, new TextEncoder().encode(file.text));
    const result = await a.api.call('chatImport', { file: back }, as);
    expect(result).toMatchObject({ source: 'fnloom', imported: 1 });
    const copy = result.newest;
    if (copy === undefined) throw new Error('nothing imported');
    expect(copy).not.toBe(chat);
    const imported = await threadView(a, copy);
    expect(canonical(imported)).toEqual(canonical(before));
    // the original reads as it did (its ids, runs and cost)
    expect(await threadView(a, chat)).toEqual(before);
    // and again: skipped
    expect(await a.api.call('chatImport', { file: back }, as)).toMatchObject({ imported: 0, skipped: 1 });
  });

  it('names no one of the importing hub into the chat, and settles what was still going as history', async () => {
    const file = await a.api.call('chatExport', { session: chat, format: 'json' }, { headers: a.headers });
    const exported = ChatExport.parse(JSON.parse(file.text));
    const history = exported.history;
    if (history === undefined) throw new Error('no history');
    // a crafted export: Bo is given the id of someone of hub B, said to be an agent; a turn copies another chat's turn
    // (whose run tree it would show); a call still running, a card still waiting
    const elsewhere = TurnId.parse(mintId('turn'));
    const cy = ActorId.parse(mintId('actor'));
    await b.running.services.store.table('actors').insert({ id: cy, kind: 'user', name: 'Cy', about: '', email: 'cy@example.com', role: 'member', createdAt: 1, disabled: false });
    const [firstRun] = history.runs.filter((r) => r.fn === 'hub/run_status');
    const [firstCard] = history.approvals;
    if (firstRun === undefined || firstCard === undefined) throw new Error('no run or card');
    const crafted: unknown = JSON.parse(JSON.stringify({
      // (a conversation of its own: the first test imported this chat into hub B already)
      ...exported, chat: { ...exported.chat, id: mintId('session') },
      history: {
        ...history, actors: history.actors.map((x) => (x.id === BO ? { ...x, kind: 'agent' } : x)),
        turns: history.turns.map((t, i) => (i === 0 ? { ...t, copyOf: elsewhere } : t)),
        runs: history.runs.map((r) => (r.id === firstRun.id ? { ...r, status: 'running', endedAt: undefined } : r)),
        approvals: history.approvals.map((x) => (x.id === firstCard.id ? { ...x, status: 'pending' } : x)),
      },
    }).replaceAll(BO, cy));
    const up = await upload(b, 'crafted.json', 'application/json', new TextEncoder().encode(JSON.stringify(crafted)));
    const result = await b.api.call('chatImport', { file: up }, { headers: b.headers });
    const copy = result.newest;
    if (copy === undefined) throw new Error('nothing imported');
    const { store } = b.running.services;
    const session = await store.table('sessions').get(copy);
    expect(session?.participants.map((p) => p.actor)).not.toContain(cy);
    expect(session?.importedView?.people.map((p) => p.name)).toContain('Bo');
    const runs = (await store.table('runs').find({ where: { session: copy }, limit: 100 })).items;
    expect(runs.filter((r) => r.fn === 'hub/run_status').map((r) => r.status).sort()).toEqual(['cancelled', 'cancelled']);
    const cards = (await store.table('approvals').find({ where: { run: { in: runs.map((r) => r.id) } }, limit: 10 })).items;
    expect(cards.map((x) => x.status).sort()).toEqual(['denied', 'expired']);
    expect(await store.table('runs').count({ status: { in: ['queued', 'running', 'awaiting-approval', 'waiting', 'paused'] } })).toBe(0);
    expect(await store.table('turns').count({ copyOf: elsewhere })).toBe(0);
  });

  it('refuses an export from a newer fnloom, saying so', async () => {
    const as = { headers: a.headers };
    const file = await a.api.call('chatExport', { session: chat, format: 'json' }, as);
    const newer = JSON.stringify({ ...ChatExport.parse(JSON.parse(file.text)), version: 3 });
    const up = await upload(b, 'newer.json', 'application/json', new TextEncoder().encode(newer));
    await expect(b.api.call('chatImport', { file: up }, { headers: b.headers })).rejects.toMatchObject({ status: 422, code: 'IMPORT_REFUSED', message: containing('newer fnloom (export format 3)') });
  });
});
