/**
 * Saved llm fns on a hub with every real module (an in-memory database) and a scripted model: `hub/llm_save` refuses
 * what can't work (an unknown placeholder, a name the hub keeps, args that aren't an obj, a fn the person can't use,
 * itself without `selfCalls`) with every problem at once, saves a private one without asking anyone, keeps versions
 * and undoes; the hub describes it (signature, deps, a read-only mode when its fns only read); `hub/llm_try` calls no
 * model; `hub/llm_remove` removes it; the chat calls it like any other fn and its run keeps a transcript;
 * `hub/make_llm` writes one through `hub/llm_try` and `hub/llm_save`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, Json, LlmFnSpec, mintId, QualifiedName, RunId, type LlmFnSpecInput, type SessionId, type TurnId, type UserView } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, TEST_KEYS, testSettings, webRig, type WebRig } from '../api/testing/rig.ts';
import { openPersonTurn } from '../api/web/access.ts';
import { llmFnHandlers, runTranscript } from '../api/web/llm-fns.ts';
import { memoryLog } from '../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, calls, says, type ScriptedReply } from '../execution/testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';
import { GatewayModelLink, payloadOf, saveAsks, specOf } from './llm-fns.ts';

/** Matchers typed as the values they stand for, so they sit in expected objects. */
const containing = (text: string): unknown => expect.stringContaining(text);

const dir = mkdtempSync(join(tmpdir(), 'harness-llm-fns-'));
let running: RunningHub;
let http: WebRig;
let httpAs: ReturnType<WebRig['as']>;
const provider = new ScriptedProvider();
const ADA = ActorId.parse(mintId('actor'));
const BEN = ActorId.parse(mintId('actor'));
const ADA_VIEW: UserView = { id: ADA, kind: 'user', name: 'Ada', email: 'ada@example.com', role: 'admin', timeZone: 'UTC' };
const BEN_VIEW: UserView = { id: BEN, kind: 'user', name: 'Ben', email: 'ben@example.com', role: 'member', timeZone: 'UTC' };

beforeAll(async () => {
  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => TEST_KEYS.jwtSecret, vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DB_FILE: ':memory:', FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    },
    modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: provider }, models: [TEST_MODEL] }) }),
  });
  // a signed-in admin for the web API, made while the hub has no one yet
  http = await webRig({ hub: running.services });
  httpAs = http.as(await http.admin());
  await running.services.store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  await running.services.store.table('actors').insert({ id: BEN, kind: 'user', name: 'Ben', about: '', email: 'ben@example.com', role: 'member', createdAt: 1, disabled: false });
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** Run a hub fn as a person in a turn of theirs, and wait for it. */
async function run(fn: string, given: unknown, who: UserView = ADA_VIEW): Promise<{ run: RunId; turn: TurnId; status: string; result?: Json; problems: string[]; error?: string }> {
  const { execution } = running.services;
  const args = Json.parse(given);
  const turn = await openPersonTurn(running.services, who);
  const started = await execution.runs.start({ fn: QualifiedName.parse(fn), args, turn: turn.id, key: 'test', actor: who.id, caller: who.id, priority: turn.priority, background: false, handlers: [] });
  const settled = await started.settled;
  await turn.finish(settled.status === 'done');
  const row = await execution.runs.get(started.run);
  const outcome = row?.outcome;
  return {
    run: started.run, turn: turn.id, status: row?.status ?? 'gone',
    ...(outcome?.status === 'done' ? { result: outcome.result } : {}),
    problems: outcome?.status === 'invalid-input' ? outcome.invalid.problems.map((p) => p.message) : [],
    ...(outcome?.status === 'failed' ? { error: outcome.error.message } : {}),
  };
}

const TRIAGE: LlmFnSpecInput = {
  name: 'triage_ticket', description: 'Sorts a support message into billing, bug or question and rates its urgency.',
  usage: 'Use it for each support message.',
  args: { name: 'obj', props: { message: { type: { name: 'text' } } } },
  returns: { name: 'obj', props: { category: { type: { name: 'enum', generic: { V: { name: 'text' } }, options: { values: { billing: 'billing', bug: 'bug', question: 'question' } } } }, urgency: { type: { name: 'num', options: { min: 1, max: 5 } } } } },
  instructions: 'Sort this support message and rate how urgent it is.\n\n{{args.message}}',
  fns: [],
};

describe('hub/llm_save', () => {
  it('refuses what can\'t work with every problem at once, and makes no fn', async () => {
    const saved = await run('hub/llm_save', {
      ...TRIAGE, name: 'chatty', args: { name: 'text' }, instructions: 'Say {{args.mesage}} and {{who}}', fns: ['nowhere/thing'],
    });
    expect(saved.status).toBe('invalid-input');
    const text = saved.problems.join('\n');
    expect(text).toContain('"chatty" starts with "chat"');
    expect(text).toContain('args must be an obj');
    expect(text).toContain('nowhere/thing');
    expect(text).toContain('{{who}}');
    expect(await running.services.catalog.fn(QualifiedName.parse('hub/chatty'))).toBeUndefined();
  });

  it('refuses a placeholder that is not a declared arg, a hub name, and listing itself with selfCalls 0', async () => {
    const saved = await run('hub/llm_save', { ...TRIAGE, name: 'loop_back', instructions: 'Sort {{args.mesage}}', fns: ['hub/loop_back'] });
    expect(saved.problems.join('\n')).toMatch(/args\.mesage, which is not declared[\s\S]*selfCalls/);
    const reserved = await run('hub/llm_save', { ...TRIAGE, name: 'fns_search' });
    expect(reserved.problems.join('\n')).toContain('starts with "fns_"');
  });

  it('saves a private one without asking anyone; the hub describes it and a save over it makes version 2', async () => {
    const asked = await running.services.store.table('approvals').count({});
    const saved = await run('hub/llm_save', TRIAGE);
    expect(saved).toMatchObject({ status: 'done', result: { fn: 'hub/triage_ticket', version: 1, created: true } });
    expect(await running.services.store.table('approvals').count({})).toBe(asked);
    const fn = await running.services.catalog.fn(QualifiedName.parse('hub/triage_ticket'));
    expect(fn).toMatchObject({ origin: 'runtime', decl: { kind: 'hub/llm', args: TRIAGE.args, returns: TRIAGE.returns, effects: { mode: 'read' } } });
    expect(fn?.decl.examples?.length).toBeGreaterThan(0);
    expect((await running.services.access.sharing({ kind: 'fn', fn: QualifiedName.parse('hub/triage_ticket') }))).toMatchObject({ owner: ADA, visibility: 'private' });
    if (fn === undefined) throw new Error('no fn');
    expect(specOf(fn)).toMatchObject({ name: 'triage_ticket', instructions: TRIAGE.instructions });
    const taken = await run('hub/llm_save', TRIAGE);
    expect(taken.problems.join(' ')).toContain('is taken');
    const again = await run('hub/llm_save', { ...TRIAGE, description: 'Sorts support messages.', replace: true });
    expect(again).toMatchObject({ status: 'done', result: { version: 2, created: false } });
  });

  it('keeps it private to its person: another person can neither see nor save over it', async () => {
    const theirs = await run('hub/llm_save', { ...TRIAGE, replace: true }, BEN_VIEW);
    expect(theirs.status).not.toBe('done');
  });

  it('describes a fn that calls a write fn as writing', async () => {
    const saved = await run('hub/llm_save', { ...TRIAGE, name: 'note_taker', returns: { name: 'text' }, fns: ['hub/remember'] });
    expect(saved.status).toBe('done');
    const fn = await running.services.catalog.fn(QualifiedName.parse('hub/note_taker'));
    expect(fn?.decl.deps).toEqual(['hub/remember']);
    expect(fn?.decl.effects?.mode).not.toBe('read');
  });

  it('asks who sharing asks: no one when private, the person when shared, an admin when everyone may use it', () => {
    expect(saveAsks({})).toBe('allow');
    expect(saveAsks({ share: { visibility: 'shared', with: [BEN] } })).toEqual({ by: 'turn-user' });
    expect(saveAsks({ share: { visibility: 'public', with: [] } })).toEqual({ by: 'admins' });
  });

  it('makes a payload that sees only its args: no injected context, nothing to load', () => {
    expect(payloadOf(LlmFnSpec.parse(TRIAGE))).toMatchObject({ injected: 'none', canLoad: 'none', maxIterations: 8, tools: [] });
  });
});

describe('hub/llm_try', () => {
  it('renders the prompt with sample args and lists its problems, calling no model', async () => {
    const before = provider.requests.length;
    const tried = await run('hub/llm_try', { ...TRIAGE, sample: { message: 'I was charged twice.' } });
    expect(tried.status).toBe('done');
    const prompt: unknown = expect.stringContaining('I was charged twice.');
    const model: unknown = expect.stringContaining('chat');
    expect(tried.result).toMatchObject({ prompt, problems: [], model });
    const bad = await run('hub/llm_try', { args: TRIAGE.args, instructions: '{{args.nope}}' });
    expect(JSON.stringify(bad.result)).toContain('args.nope');
    expect(provider.requests.length).toBe(before);
  });
});

describe('calling a saved llm fn', () => {
  it('is called from the chat like any other fn, and its run keeps a transcript', async () => {
    const { chat: service, store } = running.services;
    const session: SessionId = (await service.sessions.create({ owner: ADA })).id;
    provider.script(
      calls([['hub__fns_load', { fns: ['hub/triage_ticket'] }]]),
      calls([['hub__triage_ticket', { message: 'The app crashes when I log in.' }]]),
      says(JSON.stringify({ category: 'bug', urgency: 4 })),
      says('It is a bug, urgency 4.'),
    );
    const sent = await service.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'Sort this: the app crashes when I log in.' }], client: { timeZone: 'UTC', locale: 'en', now: 0 } });
    for (let i = 0; i < 500 && (await store.table('turns').get(sent.turn))?.status === 'running'; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const runs = (await store.table('runs').find({ where: { turn: sent.turn }, limit: 50 })).items;
    const called = runs.find((one) => one.fn === 'hub/triage_ticket');
    expect(called?.outcome).toEqual({ status: 'done', result: { category: 'bug', urgency: 4 } });
    if (called === undefined) throw new Error('no run');
    const transcript = await runTranscript(running.services, called.id, ADA_VIEW);
    expect(transcript.prompt).toContain('The app crashes when I log in.');
    expect(transcript.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(transcript.answer).toEqual({ category: 'bug', urgency: 4 });
    expect(transcript.llmCalls).toHaveLength(1);
    await expect(runTranscript(running.services, called.id, BEN_VIEW)).rejects.toThrow();
  });
});

describe('hub/make_llm', () => {
  it('works out the signature and prompt, checks the draft with hub/llm_try and saves it with hub/llm_save', async () => {
    const draft = {
      name: 'summarize_note', description: 'Summarizes a note in one line.', usage: 'Use it to shorten a note.',
      instructions: 'Summarize this note in one line:\n\n{{args.note}}', fns: [], sample: { note: 'Buy milk, eggs and bread before Friday.' },
    };
    const replies: ScriptedReply[] = [
      calls([['search', { text: 'summarize a note' }]]),
      calls([['signature', { args: { name: 'obj', props: { note: { type: { name: 'text' } } } }, returns: { name: 'text' } }]]),
      calls([['draft', { draft: { ...draft, instructions: 'Summarize {{args.text}}' } }]]),
      calls([['draft', { draft }]]),
      calls([['save', {}]]),
      says('Saved hub/summarize_note.'),
    ];
    provider.script(...replies);
    const made = await run('hub/make_llm', { request: 'Summarize a note in one line. Arg: note (text).' });
    expect(made).toMatchObject({ status: 'done', result: { fn: 'hub/summarize_note', reused: false } });
    const children = (await running.services.store.table('runs').find({ where: { parent: made.run }, limit: 20 })).items.map((one) => `${one.fn}:${one.status}`).sort();
    expect(children).toEqual(['hub/llm_save:done', 'hub/llm_try:done', 'hub/llm_try:done']);
    expect(await running.services.catalog.fn(QualifiedName.parse('hub/summarize_note'))).toMatchObject({ decl: { kind: 'hub/llm' } });
    // the first draft's problem went back to the agent
    const told = JSON.stringify(provider.requests.at(-3)?.messages.filter((m) => m.role === 'tool'));
    expect(told).toContain('args.text');
  });
});

describe('hub/llm_remove', () => {
  it('removes a saved llm fn for its owner, and refuses the hub\'s own agents', async () => {
    const removed = await run('hub/llm_remove', { fn: 'hub/note_taker' });
    expect(removed).toMatchObject({ status: 'done', result: { fn: 'hub/note_taker' } });
    expect(await running.services.catalog.fn(QualifiedName.parse('hub/note_taker'))).toBeUndefined();
    const chat = await run('hub/llm_remove', { fn: 'hub/chat' });
    expect(chat.status).toBe('failed');
  });
});

describe('the editor\'s endpoints', () => {
  it('reads one for its editor, dry-runs, saves, runs and removes it as the signed-in person', async () => {
    const web = llmFnHandlers(running.services);
    const spec = LlmFnSpec.parse({ ...TRIAGE, name: 'web_triage' });
    await expect(web.llmFnSave({ ...spec, instructions: '{{args.nope}}' }, ADA_VIEW)).rejects.toThrow(/args\.nope/);
    expect(await web.llmFnSave(spec, ADA_VIEW)).toMatchObject({ saved: { fn: 'hub/web_triage', version: 1 } });
    expect(await web.llmFnGet({ fn: QualifiedName.parse('hub/web_triage') }, ADA_VIEW)).toMatchObject({ owner: ADA, editable: true, spec: { name: 'web_triage' } });
    await expect(web.llmFnGet({ fn: QualifiedName.parse('hub/web_triage') }, BEN_VIEW)).rejects.toThrow();
    await expect(web.llmFnGet({ fn: QualifiedName.parse('hub/chat') }, ADA_VIEW)).rejects.toThrow();
    expect((await web.llmFnTry({ ...spec, sample: { message: 'hi' } }, ADA_VIEW)).prompt).toContain('hi');
    // sharing with everyone waits for an admin; Ben is no admin
    const shared = await web.llmFnSave(LlmFnSpec.parse({ ...TRIAGE, name: 'ben_triage', share: { visibility: 'public', with: [] } }), BEN_VIEW);
    expect(shared.waiting?.message).toContain('admin');
    provider.script(says(JSON.stringify({ category: 'question', urgency: 1 })));
    const started = await web.llmFnRun({ fn: QualifiedName.parse('hub/web_triage'), args: { message: 'How do I reset my password?' } }, ADA_VIEW);
    for (let i = 0; i < 300 && (await running.services.store.table('runs').get(started.run))?.status !== 'done'; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await running.services.store.table('runs').get(started.run))?.outcome).toEqual({ status: 'done', result: { category: 'question', urgency: 1 } });
    await expect(web.llmFnRun({ fn: QualifiedName.parse('hub/chat'), args: {} }, ADA_VIEW)).rejects.toThrow();
    expect(await web.llmFnRemove({ fn: QualifiedName.parse('hub/web_triage') }, ADA_VIEW)).toMatchObject({ fn: 'hub/web_triage' });
    await expect(web.llmFnRemove({ fn: QualifiedName.parse('hub/web_triage') }, ADA_VIEW)).rejects.toThrow();
  });
});

describe('hub/make_llm, more', () => {
  it('reuses a saved llm fn that already does the whole request', async () => {
    provider.script(calls([['search', { text: 'triage support message' }]]), calls([['reuse', { fn: 'hub/triage_ticket' }]]), says('Reusing hub/triage_ticket.'));
    const made = await run('hub/make_llm', { request: 'Sort a support message and rate its urgency.' });
    expect(made).toMatchObject({ status: 'done', result: { fn: 'hub/triage_ticket', reused: true } });
  });

  it('refuses to change a fn that is not a saved llm fn', async () => {
    const made = await run('hub/make_llm', { request: 'Be nicer.', fn: 'hub/chat' });
    const said: unknown = expect.stringContaining('not a saved llm fn');
    expect(made).toMatchObject({ status: 'failed', error: said });
  });

  it('calls models only through the gateway, chat calls alone', async () => {
    const link = new GatewayModelLink(running.services.execution.llm, RunId.parse(mintId('run')), new AbortController().signal);
    expect(link.connected()).toBe(true);
    expect(await link.models()).toEqual([]);
    await expect(link.model({ modality: 'embed', texts: ['x'] })).rejects.toThrow('only chat calls');
  });
});

describe('the editor\'s endpoints on the web API', () => {
  it('serve the editor and the transcript to a signed-in person', async () => {
    const web = http;
    const as = httpAs;
    const spec = LlmFnSpec.parse({ ...TRIAGE, name: 'http_triage' });
    expect((await web.client.call('llmFnTry', { ...spec, sample: { message: 'hey' } }, as)).prompt).toContain('hey');
    expect(await web.client.call('llmFnSave', spec, as)).toMatchObject({ saved: { fn: 'hub/http_triage' } });
    expect(await web.client.call('llmFnGet', { fn: QualifiedName.parse('hub/http_triage') }, as)).toMatchObject({ editable: true });
    // My fns lists what the person saved, with its kind and who may use it
    const mine = await web.client.call('myFns', {}, as);
    expect(mine.find((fn) => fn.name === 'hub/http_triage')).toMatchObject({ kind: 'hub/llm', system: 'hub', visibility: 'private', available: true, description: TRIAGE.description });
    expect(mine.every((fn) => !fn.name.startsWith('hub/chat'))).toBe(true);
    // every person may list the model categories (names, words and models: nothing else)
    await running.services.store.table('modelCategories').put({ id: mintId('modelCategory'), name: 'fast', description: 'Quick.', models: [TEST_MODEL.id] });
    expect(await web.client.call('modelCategoryList', {}, as)).toEqual([{ name: 'fast', description: 'Quick.', models: [TEST_MODEL.id] }]);
    provider.script(says(JSON.stringify({ category: 'bug', urgency: 2 })));
    const { run: id } = await web.client.call('llmFnRun', { fn: QualifiedName.parse('hub/http_triage'), args: { message: 'It crashes.' } }, as);
    for (let i = 0; i < 300 && (await running.services.store.table('runs').get(id))?.status !== 'done'; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await web.client.call('runTranscript', { run: id }, as)).answer).toEqual({ category: 'bug', urgency: 2 });
    expect(await web.client.call('llmFnRemove', { fn: QualifiedName.parse('hub/http_triage') }, as)).toMatchObject({ fn: 'hub/http_triage' });
  });
});

describe('undoing llm fn saves and removals', () => {
  it('takes a save back (removing a fn it made) and brings a removed fn back', async () => {
    const { execution, catalog } = running.services;
    const made = await run('hub/llm_save', { ...TRIAGE, name: 'undo_me' });
    expect(made.status).toBe('done');
    expect(await execution.runs.undo(made.run, ADA)).toMatchObject({ status: 'undone', summary: containing('Removed hub/undo_me') });
    expect(await catalog.fn(QualifiedName.parse('hub/undo_me'))).toBeUndefined();

    const again = await run('hub/llm_save', { ...TRIAGE, name: 'undo_me' });
    expect(again.status).toBe('done');
    const removed = await run('hub/llm_remove', { fn: 'hub/undo_me' });
    expect(removed.status).toBe('done');
    expect(await execution.runs.undo(removed.run, ADA)).toMatchObject({ status: 'undone', summary: containing('Restored hub/undo_me') });
    expect(await catalog.fn(QualifiedName.parse('hub/undo_me'))).toMatchObject({ decl: { kind: 'hub/llm' } });
  });
});

describe('hub/make_llm, its steps', () => {
  it('changes a saved llm fn: loads fns, keeps its name and saves over it', async () => {
    const base = await run('hub/llm_save', { ...TRIAGE, name: 'edit_me', model: { model: TEST_MODEL.id }, maxIterations: 4 });
    expect(base.status).toBe('done');
    const draft = { name: 'edit_me', description: 'Sorts a support message, kindly.', usage: 'Use it per message.', instructions: 'Sort kindly: {{args.message}}', fns: [], sample: { message: 'Hello' } };
    provider.script(
      calls([['search', { text: 'support message' }]]),
      calls([['load', { fns: ['hub/fns_search', 'fns_search', 'nowhere/thing'] }]]),
      calls([['draft', { draft: { ...draft, name: 'renamed' } }]]),
      calls([['draft', { draft }]]),
      calls([['save', {}]]),
      says('Changed hub/edit_me.'),
    );
    const made = await run('hub/make_llm', { request: 'Be kinder.', fn: 'hub/edit_me' });
    expect(made).toMatchObject({ status: 'done', result: { fn: 'hub/edit_me', reused: false, version: 2 } });
    // what the agent was told: its signature and prompt, the fns it loaded, and to keep the name
    const told = JSON.stringify(provider.requests.slice(-6).map((request) => request.messages));
    expect(told).toContain('Change hub/edit_me (keep its name edit_me)');
    expect(told).toContain('nowhere/thing: no fn you can use has that name.');
    expect(told).toContain('Keep the name');
    const fn = await running.services.catalog.fn(QualifiedName.parse('hub/edit_me'));
    expect(fn === undefined ? undefined : specOf(fn)).toMatchObject({ instructions: 'Sort kindly: {{args.message}}', model: { model: TEST_MODEL.id }, maxIterations: 4 });
  });

  it('turns a draft away before the signature, a bad signature, a taken name and a reuse of no llm fn, then refuses when nothing is saved', async () => {
    const draft = { name: 'triage_ticket', description: 'Sorts.', usage: 'Use it.', instructions: 'Sort {{args.message}}', fns: [], sample: { message: 'x' } };
    provider.script(
      calls([['search', { text: 'sort messages' }]]),
      calls([['load', { fns: ['hub/fns_search'] }]]),
      calls([['draft', { draft }]]),
      calls([['signature', { args: 'text', returns: { name: 'nope', props: {} } }]]),
      calls([['signature', { args: { name: 'nope', props: {} }, returns: 5 }]]),
      calls([['signature', { args: { name: 'obj', props: { message: { type: { name: 'text' } } } }, returns: { name: 'text' } }]]),
      calls([['draft', { draft }]]),
      calls([['reuse', { fn: 'hub/chat' }]]),
      says('I could not make it.'),
    );
    const made = await run('hub/make_llm', { request: 'Sort messages.' });
    expect(made.status).toBe('failed');
    expect(made.error).toContain('No llm fn was written');
    const told = JSON.stringify(provider.requests.slice(-9).map((request) => request.messages));
    expect(told).toContain('Declare the signature first');
    expect(told).toContain('args must be a gin type');
    expect(told).toContain('returns must be a gin type');
    expect(told).toContain('args: \\"nope\\" is not a type');
    expect(told).toContain('hub/triage_ticket is taken');
    expect(told).toContain('only an llm fn can be reused');
  });
});
