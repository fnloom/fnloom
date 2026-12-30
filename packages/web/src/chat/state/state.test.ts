import { ApiError } from '@ayepi/core/client';
import { ActorId, BudgetRule, InstanceName, QualifiedName, DeliveryId, MessageId, ResourceUri, RunId, SessionId, SystemName, TurnId, type ChatCapabilities, type Suggestion, type TreeNode } from '@fnloom/core';
import { action, attachment, client, fn, g, kind, system, type AttachmentViewOf, type FnView, type FnViewOf, type UntypedFn } from '@fnloom/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COALESCE_MS } from '../../state/coalesce.ts';
import { h, nextTick } from 'vue';
import { failingCaller, fakeCaller, memoryStore, supersedingAnswers } from '../../test/fakes.ts';
import {
  approval, capabilities, fakeChat, fakeChatApi, fakePreviews, fakeRecorder, fakeSender, fakeSessionEvents, handlerCall, message, run, session, summary, T0, tree,
} from '../test/fakes.ts';
import { emptyRun, type RunView } from '../logic/runs.ts';
import { CapabilitiesStore } from './capabilities.ts';
import { CollapseStore, fnKind } from './collapse.ts';
import { GROUP_KIND, ViewPrefsStore } from './view-prefs.ts';
import { ComposerStore, draftKey } from './composer.ts';
import { Inspector } from './inspect.ts';
import { MentionCards } from './mentions.ts';
import { RendererHub } from './renderers.ts';
import { sendDraft } from './send.ts';
import { SessionListStore } from './sessions.ts';
import { DraftSuggestions } from './suggest.ts';
import { forgetSpentShown, stateKey, ThreadStore, undoSummary, type FrameScheduler } from './thread.ts';
import { UploadQueue } from './uploads.ts';
import { base64, dictationMode, Pieces, RecordedDictation, SpeechDictation, StreamedDictation, VoiceStore, type SpeechRecognizer } from './voice.ts';

/** Past the wait a burst of `capabilities` events is read after (`coalesced`), and what that read set off. */
const coalescedRead = async (): Promise<void> => { await new Promise((resolve) => { setTimeout(resolve, COALESCE_MS + 20); }); await flush(); };


const S1 = SessionId.parse('ses_1');
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) { await Promise.resolve(); } };

function events() {
  const listeners = new Set<(event: Parameters<ReturnType<typeof fakeChat>['pushUser']>[0]) => void>();
  return {
    subscribe: (listener: (event: Parameters<ReturnType<typeof fakeChat>['pushUser']>[0]) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    push: (event: Parameters<ReturnType<typeof fakeChat>['pushUser']>[0]) => { for (const l of listeners) { l(event); } },
  };
}

/** Streamed words drawn as they come (the stream's frames are `stream.test.ts`'s). */
const drawNow: FrameScheduler = (draw) => { draw(); return () => undefined; };

function thread(api = fakeChatApi()) {
  const channel = fakeSessionEvents();
  const changed = vi.fn();
  const store = new ThreadStore(S1, {
    api, events: channel.subscribe, clock: () => T0, client: () => ({ timeZone: 'UTC', locale: 'en', now: T0 }), me: () => session().owner, changed, frame: drawNow,
  }, { page: 2, runsOnOpen: 10, typingFor: 1_000, presenceEvery: 3_000 });
  return { store, api, channel, changed, push: (event: Parameters<typeof channel.push>[1]) => { channel.push(S1, event); } };
}

afterEach(() => { vi.useRealTimers(); forgetSpentShown(); });

describe('SessionListStore', () => {
  it('loads, searches with the search caller (only its newest answer shows), and keeps rows live from the user channel', async () => {
    const api = fakeChatApi();
    const page = (body: { query?: { text?: string | undefined } | undefined } | undefined) => Promise.resolve({ items: body?.query?.text === 'zzz' ? [] : [summary({ id: 'ses_a', updatedAt: T0 }), summary({ id: 'ses_b', updatedAt: T0 - 1 })], cursor: 'next' });
    api.sessions = fakeCaller<'sessions'>(page);
    const answers = supersedingAnswers<Awaited<ReturnType<typeof page>>>();
    const search = { ...fakeCaller<'sessions'>(async (body) => answers.next(await page(body))), cancel: answers.cancel };
    api.searchSessions = search;
    const channel = events();
    const list = new SessionListStore(api, channel.subscribe);
    list.start();
    await list.load();
    expect(list.items.value.map((s) => s.id)).toEqual(['ses_a', 'ses_b']);
    expect(list.hasMore.value).toBe(true);

    channel.push({ type: 'session', session: summary({ id: 'ses_b', updatedAt: T0 + 5, status: 'running' }) });
    expect(list.items.value.map((s) => [s.id, s.status])).toEqual([['ses_b', 'running'], ['ses_a', 'idle']]);

    list.setSearch('zz');
    list.setSearch('zzz');
    await flush();
    expect(list.loading.value).toBe(true);
    await answers.settle();
    await flush();
    expect(search.calls.at(-1)?.[0]).toMatchObject({ query: { text: 'zzz', filters: [{ field: 'archived', op: 'is', value: false }] } });
    expect(list.items.value).toEqual([]);
    expect(list.loading.value).toBe(false);
    expect(list.problem.value).toBe('');
    list.stop();
  });

  it('pages on, switches to the archived chats, and finds a listed chat', async () => {
    const api = fakeChatApi();
    api.sessions = fakeCaller<'sessions'>((body) => Promise.resolve(body?.query?.cursor === 'next'
      ? { items: [summary({ id: 'ses_b', updatedAt: T0 - 1 }), summary({ id: 'ses_c', updatedAt: T0 - 2 })] }
      : { items: body?.query?.filters?.some((f) => f.field === 'archived' && 'value' in f && f.value === true) === true ? [summary({ id: 'ses_old', archived: true })] : [summary({ id: 'ses_a', updatedAt: T0 }), summary({ id: 'ses_b', updatedAt: T0 - 1 })], cursor: 'next' }));
    const list = new SessionListStore(api, events().subscribe);
    await list.load();
    await list.loadMore();
    expect(list.items.value.map((s) => s.id)).toEqual(['ses_a', 'ses_b', 'ses_c']);
    expect(list.hasMore.value).toBe(false);
    await list.loadMore();
    expect(api.sessions.calls).toHaveLength(2);
    expect(list.find(SessionId.parse('ses_c'))?.id).toBe('ses_c');
    expect(list.find(SessionId.parse('ses_x'))).toBeUndefined();
    await list.showArchived(true);
    expect(list.archived.value).toBe(true);
    expect(list.items.value.map((s) => s.id)).toEqual(['ses_old']);
    api.sessions = failingCaller<'sessions'>(new ApiError(500, 'boom', undefined));
    await list.showArchived(false);
    expect(list.problem.value).toBe('The hub had a problem. Try again in a moment.');
    expect(list.loading.value).toBe(false);
  });

  it('deletes a chat at once, and brings it back if the hub refuses', async () => {
    const api = fakeChatApi();
    api.sessions = fakeCaller<'sessions'>(() => Promise.resolve({ items: [summary({ id: 'ses_a', updatedAt: T0 }), summary({ id: 'ses_b', updatedAt: T0 - 1 })] }));
    const list = new SessionListStore(api, events().subscribe);
    await list.load();
    let refuse: (error: unknown) => void = () => undefined;
    api.deleteSession = fakeCaller<'deleteSession'>(() => new Promise((_, reject) => { refuse = reject; }));
    const removing = list.remove(SessionId.parse('ses_a'));
    expect(list.items.value.map((s) => s.id)).toEqual(['ses_b']);
    refuse(new ApiError(409, 'busy', undefined));
    expect(await removing).toBe(false);
    expect(list.items.value.map((s) => s.id)).toEqual(['ses_a', 'ses_b']);
    expect(list.problem.value).toBe('That changed while you were working. Reload and try again.');
    api.deleteSession = fakeCaller<'deleteSession'>(() => Promise.resolve({ deleted: true }));
    expect(await list.remove(SessionId.parse('ses_a'))).toBe(true);
    expect(list.items.value.map((s) => s.id)).toEqual(['ses_b']);
  });

  it('renames at once and puts it back if the hub refuses; archiving leaves the list', async () => {
    const api = fakeChatApi();
    api.sessions = fakeCaller<'sessions'>(() => Promise.resolve({ items: [summary({ id: 'ses_1', title: 'Old' })] }));
    const list = new SessionListStore(api, events().subscribe);
    await list.load();
    api.updateSession = failingCaller<'updateSession'>(new ApiError(500, 'boom', undefined));
    expect(await list.rename(S1, 'New')).toBe(false);
    expect(list.items.value[0]?.title).toBe('Old');
    expect(list.problem.value).not.toBe('');
    api.updateSession = fakeCaller<'updateSession'>(({ session: id, archived }) => Promise.resolve(session({ id, archived })));
    expect(await list.archive(S1, true)).toBe(true);
    expect(list.items.value).toEqual([]);
    const made = await list.create();
    expect(made).toBe('ses_new');
    expect(list.items.value[0]?.id).toBe('ses_new');
  });

  it('files a chat in a folder at once and takes it out again, sending the hub the folder or null (plan 2026-12-08 Phase 4 item 3)', async () => {
    const api = fakeChatApi();
    api.sessions = fakeCaller<'sessions'>(() => Promise.resolve({ items: [summary({ id: 'ses_1', title: 'Trip' })] }));
    const list = new SessionListStore(api, events().subscribe);
    await list.load();
    const sent: unknown[] = [];
    api.updateSession = fakeCaller<'updateSession'>(({ session: id, folder }) => {
      sent.push(folder);
      return Promise.resolve(session({ id, title: 'Trip', ...(typeof folder === 'string' ? { folder } : {}) }));
    });
    expect(await list.move(S1, '  Trips ')).toBe(true);
    expect(list.items.value[0]?.folder).toBe('Trips');
    expect(await list.move(S1, null)).toBe(true);
    expect(list.items.value[0]?.folder).toBeUndefined();
    expect(sent).toEqual(['Trips', null]);
    api.updateSession = failingCaller<'updateSession'>(new ApiError(500, 'boom', undefined));
    expect(await list.move(S1, 'Work')).toBe(false);
    expect(list.items.value[0]?.folder).toBeUndefined();
  });

  it("opens the blank chat there is rather than saving another, and lists blanks only while they're open", async () => {
    const api = fakeChatApi();
    api.sessions = fakeCaller<'sessions'>(() => Promise.resolve({ items: [summary({ id: 'ses_used', createdAt: T0 - 10, updatedAt: T0 }), summary({ id: 'ses_blank', createdAt: T0 - 5, updatedAt: T0 - 5 })] }));
    const list = new SessionListStore(api, events().subscribe);
    await list.load();
    expect(list.listed().map((s) => s.id)).toEqual(['ses_used']);
    expect(list.listed(SessionId.parse('ses_blank')).map((s) => s.id)).toEqual(['ses_used', 'ses_blank']);
    expect(await list.create()).toBe('ses_blank');
    expect(api.createSession.calls).toHaveLength(0);
    expect(await list.create({ title: 'Plans' })).toBe('ses_new');
    expect(api.createSession.calls).toHaveLength(1);
  });
});

describe('CapabilitiesStore', () => {
  it('reads again when the hub says they changed, and follows system status', async () => {
    const api = fakeChatApi();
    const channel = events();
    const caps = new CapabilitiesStore(api, channel.subscribe);
    caps.start();
    await caps.load(S1);
    expect(caps.can.value).toEqual({ mention: true, command: true, invoke: true, upload: true, voice: true });
    expect(caps.online('fs')).toBe(true);
    channel.push({ type: 'system', system: SystemName.parse('fs'), status: 'disconnected' });
    expect(caps.online('fs')).toBe(false);
    api.capabilities = fakeCaller<'capabilities'>(() => Promise.resolve(capabilities({ mentions: [] })));
    channel.push({ type: 'capabilities' });
    await coalescedRead();
    expect(caps.can.value.mention).toBe(false);
    expect(caps.commandFor('fs/tree')?.name).toBe('tree');
    expect(caps.invocation('fs/edit')?.description).toBe('Edit a file');
  });

  it('reads once for a burst of changes (a hub restart says it several times), and not after it stops', async () => {
    const api = fakeChatApi();
    const channel = events();
    const caps = new CapabilitiesStore(api, channel.subscribe);
    caps.start();
    await caps.load(S1);
    const before = api.capabilities.calls.length;
    for (let i = 0; i < 6; i++) { channel.push({ type: 'capabilities' }); }
    await coalescedRead();
    expect(api.capabilities.calls.length - before).toBe(1);
    channel.push({ type: 'capabilities' });
    caps.stop();
    await coalescedRead();
    expect(api.capabilities.calls.length - before).toBe(1);
  });
});

describe('ThreadStore', () => {
  it('opens: the record, the latest page oldest first, and the runs those messages made', async () => {
    const t = thread();
    const older = message({ runs: ['run_a'] });
    const newer = message({ role: 'assistant', author: 'act_agent' });
    t.api.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [newer, older], cursor: 'c1' }));
    await t.store.open();
    await flush();
    expect(t.store.status.value).toBe('ready');
    expect(t.store.messages.value.map((m) => m.id)).toEqual([older.id, newer.id]);
    expect(t.store.hasOlder.value).toBe(true);
    expect(t.store.runs.value.get(RunId.parse('run_a'))?.args).toEqual({ path: 'docs/harness.md' });
    expect(t.changed).toHaveBeenCalled();
    expect(t.channel.listeners(S1)).toBe(1);
    t.store.close();
    expect(t.channel.listeners(S1)).toBe(0);
  });

  it('shows again on open what waits on the person, and drops it once its run settles or the turn is cancelled', async () => {
    const t = thread();
    const waitingApproval = approval({ run: 'run_ap' });
    const mine = handlerCall({ run: 'run_q' });
    const someoneElses = handlerCall({ run: 'run_q', answerer: { user: 'act_other' } });
    t.api.waiting = fakeCaller<'waiting'>(() => Promise.resolve({ approvals: [waitingApproval], handlers: [mine, someoneElses] }));
    await t.store.open();
    await flush();
    expect(t.api.waiting.calls[0]?.[0]).toEqual({ session: S1 });
    expect(t.store.approvals.value.map((a) => a.id)).toEqual([waitingApproval.id]);
    expect(t.store.handlers.value.map((h) => h.id)).toEqual([mine.id]);
    expect(t.store.runs.value.has(RunId.parse('run_ap'))).toBe(true);

    t.push({ type: 'run', run: RunId.parse('run_q'), fn: 'fs/bash', update: { type: 'status', status: 'cancelled' } });
    expect(t.store.handlers.value).toEqual([]);
    expect(t.store.approvals.value).toHaveLength(1);

    t.api.waiting = fakeCaller<'waiting'>(() => Promise.resolve({ approvals: [], handlers: [] }));
    await t.store.control('cancel');
    await flush();
    expect(t.store.approvals.value).toEqual([]);
  });

  it('shows a used-up budget a run waits on, raises it by setBudget, and drops it once the run spends or the person leaves it', async () => {
    const t = thread();
    await t.store.open();
    const budget = BudgetRule.parse({ id: 'bgt_s', target: { scope: 'session', session: S1 }, period: { window: 86_400_000 }, maxCost: 1, onLimit: 'ask', setBy: 'act_admin' });
    const run = RunId.parse('run_b');
    t.push({ type: 'budget', run, budget, reason: 'the session budget of $1.00 is used up' });
    t.push({ type: 'budget', run, budget, reason: 'the session budget of $1.00 is used up' });
    expect(t.store.budgets.value).toHaveLength(1);
    const [ask] = t.store.budgets.value;
    if (ask === undefined) { throw new Error('no budget card'); }
    expect(await t.store.raiseBudget(ask, 1)).toBe(true);
    expect(t.api.setBudget.calls[0]?.[0]).toEqual({ id: 'bgt_s', target: { scope: 'session', session: S1 }, period: { window: 86_400_000 }, maxCost: 2, onLimit: 'ask' });
    expect(t.store.budgets.value).toEqual([]);

    t.push({ type: 'budget', run, budget, reason: 'again' });
    t.push({ type: 'run', run, fn: 'hub/chat', update: { type: 'cost', cost: 0.1, total: 0.1 } });
    expect(t.store.budgets.value).toEqual([]);
    t.push({ type: 'budget', run, budget, reason: 'again' });
    t.store.leaveBudget(ask);
    expect(t.store.budgets.value).toEqual([]);
    t.api.setBudget = failingCaller<'setBudget'>(new Error('not an admin'));
    expect(await t.store.raiseBudget(ask, 1)).toBe(false);
    expect(t.store.problem.value).not.toBe('');
  });

  it('keeps what it knows waits when the hub cannot say', async () => {
    const t = thread();
    t.api.waiting = failingCaller<'waiting'>(new Error('down'));
    await t.store.open();
    t.push({ type: 'approval', approval: approval({ id: 'apr_live' }) });
    await t.store.loadWaiting();
    expect(t.store.approvals.value.map((a) => a.id)).toEqual(['apr_live']);
  });

  it('keeps a streaming answer in the order it arrived: reasoning, words, then the runs between them', async () => {
    const t = thread();
    await t.store.open();
    const id = MessageId.parse('msg_live');
    const live = (runs: string[], status: 'streaming' | 'done' = 'streaming', text = '') => message({ id, role: 'assistant', author: 'act_agent', status, runs, parts: text === '' ? [] : [{ type: 'text', text }] });
    t.push({ type: 'message', message: live([]) });
    t.push({ type: 'reasoning', message: id, text: 'Look first.' });
    t.push({ type: 'token', message: id, text: 'Let me look. ' });
    t.push({ type: 'message', message: live(['run_1']) });
    t.push({ type: 'message', message: live(['run_1']) });
    t.push({ type: 'token', message: id, text: 'Found it.' });
    expect(t.store.liveOf({ id })?.map((s) => s.kind)).toEqual(['reasoning', 'text', 'runs', 'text']);
    t.push({ type: 'message', message: live(['run_1'], 'done', 'Found it.') });
    expect(t.store.liveOf({ id })?.map((s) => s.kind)).toEqual(['reasoning', 'text', 'runs', 'text']);
  });

  it('treats an undone turn as gone: not the last turn, not undone again by an edit, not a failure', async () => {
    const t = thread();
    const asked = message({ turn: 'trn_old', parts: [{ type: 'text', text: 'first' }] });
    const failed = message({ turn: 'trn_old', role: 'assistant', author: 'act_agent', status: 'failed' });
    const note = message({ turn: 'trn_old', role: 'note', author: 'act_hub', parts: [{ type: 'text', text: 'Undid the turn.' }] });
    const again = message({ turn: 'trn_new', parts: [{ type: 'text', text: 'first' }] });
    t.api.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [again, note, failed, asked] }));
    await t.store.open();
    expect([...t.store.undone.value]).toEqual(['trn_old']);
    expect(t.store.lastTurn.value).toBe('trn_new');
    expect(t.store.turnsFrom(asked.id)).toEqual(['trn_new']);
    expect(t.store.failures.value).toBe(0);
  });

  it('shows the chat’s whole cost from the hub (its subagents and summaries too), and never a lower total when opened again', async () => {
    const api = fakeChatApi();
    let total = 5.63;
    api.sessionCost = fakeCaller<'sessionCost'>(() => Promise.resolve({ total, chat: 1.2, subagents: 4.1, summaries: 0.33, background: 0, thisTurn: 0.7, lastTurn: 0.2, calls: 40, retries: 3, rest: { system: 0, history: 0, reasoning: 0, text: 0, unsplit: 0 }, byTool: [{ fn: 'fs/read', cost: 0.9, calls: 12, estimated: false }] }));
    const first = thread(api);
    await first.store.open();
    await vi.waitFor(() => { expect(first.store.spent.value).toBeCloseTo(5.63); });
    expect(first.store.cost.value?.subagents).toBeCloseTo(4.1);
    // the hub answers lower (a reading from before the last calls settled): the shown total stays where it was
    total = 1.5;
    const again = thread(api);
    await again.store.open();
    await vi.waitFor(() => { expect(again.store.cost.value?.total).toBe(1.5); });
    expect(again.store.spent.value).toBeCloseTo(5.63);
    // a run's spend reads the total again
    total = 6;
    again.push({ type: 'run', run: RunId.parse('run_spend'), fn: 'fs/read_file', update: { type: 'cost', cost: 0.01, total: 0.01 } });
    await vi.waitFor(() => { expect(again.store.spent.value).toBe(6); });
  });

  it('reads the chat’s model and its settled answers’ models from the hub, and asks for none it hides', async () => {
    const api = fakeChatApi();
    const asked: string[][] = [];
    api.answerModels = fakeCaller<'answerModels'>(({ messages }) => {
      asked.push([...messages]);
      return Promise.resolve({ shown: true, answers: messages.map((m) => ({ message: m, models: [{ model: 'gpt-6', provider: 'openai', calls: 1, failed: 0, subagent: false }] })) });
    });
    const answer = message({ role: 'assistant', author: 'act_agent', parts: [{ type: 'text', text: 'Hi.' }] });
    const asking = message({ parts: [{ type: 'text', text: 'Hello?' }] });
    api.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [answer, asking] }));
    const t = thread(api);
    await t.store.open();
    await vi.waitFor(() => { expect(t.store.answerModels.value.get(answer.id)).toEqual([{ model: 'gpt-6', provider: 'openai', calls: 1, failed: 0, subagent: false }]); });
    expect(t.store.model.value).toMatchObject({ shown: true, next: { auto: 'router' } });
    // only answers, and each once
    expect(asked).toEqual([[answer.id]]);
    await t.store.loadModels();
    expect(asked).toHaveLength(1);
    // the hub hides model names from this person: the answers' models aren't asked for at all
    const hiddenApi = fakeChatApi();
    hiddenApi.chatModel = fakeCaller<'chatModel'>(() => Promise.resolve({ shown: false }));
    let askedHidden = 0;
    hiddenApi.answerModels = fakeCaller<'answerModels'>(() => { askedHidden += 1; return Promise.resolve({ shown: false, answers: [] }); });
    hiddenApi.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [answer] }));
    const hidden = thread(hiddenApi);
    await hidden.store.open();
    await vi.waitFor(() => { expect(hidden.store.model.value).toEqual({ shown: false }); });
    expect(askedHidden).toBe(0);
  });

  it('streams tokens, including ones that arrive before their message', async () => {
    const t = thread();
    await t.store.open();
    const id = MessageId.parse('msg_stream');
    t.push({ type: 'token', message: id, text: 'Hel' });
    t.push({ type: 'message', message: message({ id, role: 'assistant', author: 'act_agent', status: 'streaming', parts: [] }) });
    t.push({ type: 'token', message: id, text: 'lo' });
    t.push({ type: 'reasoning', message: id, text: 'thinking' });
    expect(t.store.messages.value.at(-1)?.parts).toEqual([{ type: 'text', text: 'Hello' }]);
    expect(t.store.liveOf({ id })).toEqual([{ kind: 'text', text: 'Hello' }, { kind: 'reasoning', text: 'thinking' }]);
    t.push({ type: 'message', message: message({ id, role: 'assistant', author: 'act_agent', status: 'done', parts: [{ type: 'text', text: 'Hello!' }] }) });
    expect(t.store.messages.value.at(-1)?.parts).toEqual([{ type: 'text', text: 'Hello!' }]);
  });

  it('follows runs, approvals, handler calls, presence, controls and session state', async () => {
    vi.useFakeTimers();
    const t = thread();
    await t.store.open();
    t.push({ type: 'run', run: RunId.parse('run_live'), fn: 'fs/read_file', update: { type: 'status', status: 'running' } });
    t.push({ type: 'run', run: RunId.parse('run_live'), fn: 'fs/read_file', update: { type: 'cost', cost: 0.02, total: 0.02 } });
    expect(t.store.runs.value.get(RunId.parse('run_live'))?.status).toBe('running');
    expect(t.store.spent.value).toBeCloseTo(0.02);

    const waiting = approval();
    t.push({ type: 'approval', approval: waiting });
    expect(t.store.approvals.value).toHaveLength(1);
    t.push({ type: 'approval', approval: { ...waiting, status: 'approved' } });
    expect(t.store.approvals.value).toHaveLength(0);

    t.push({ type: 'handler', call: handlerCall() });
    t.push({ type: 'handler', call: handlerCall({ answerer: { system: 'fs', run: 'run_1' } }) });
    expect(t.store.handlers.value).toHaveLength(1);

    t.push({ type: 'presence', presence: { session: S1, user: ActorId.parse('act_bea'), focused: true, typing: true, lastActiveAt: T0 } });
    expect(t.store.typing.value).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.store.typing.value).toHaveLength(0);

    t.push({ type: 'controls', controls: { pause: true, cancel: true, uncancellable: [], undoLastTurn: false } });
    expect(t.store.canUndo.value).toBe(false);
    t.push({ type: 'state', system: SystemName.parse('fs'), fields: [{ name: 'cwd', type: 'h', value: '/src' }] });
    expect(t.store.state.value.get(stateKey(SystemName.parse('fs'), { name: 'cwd', type: 'h' }))).toBe('/src');
    t.push({ type: 'session', session: summary({ id: 'ses_1', status: 'running' }) });
    expect(t.store.running.value).toBe(true);
  });

  it("gives a run only the state fields its fn declared, matched by name and type, loading them on first read", async () => {
    const t = thread();
    const fs = SystemName.parse('fs');
    const run = RunId.parse('run_bash');
    t.api.state = fakeCaller<'state'>(() => Promise.resolve({ system: fs, fields: [{ name: 'cwd', type: 'text', value: '/repo' }, { name: 'last', type: 'num' }] }));
    await t.store.open();
    expect(t.store.stateOf(run)).toEqual({});
    await vi.waitFor(() => { expect(t.store.stateOf(run)).toEqual({ cwd: '/repo' }); });
    expect(t.api.state.calls).toEqual([[{ run }]]);
    // a same-named field of another type, and a field the fn never declared, stay out of its view
    t.push({ type: 'state', system: fs, fields: [{ name: 'cwd', type: 'num', value: 3 }, { name: 'other', type: 'text', value: 'x' }, { name: 'last', type: 'num', value: 7 }] });
    expect(t.store.stateOf(run)).toEqual({ cwd: '/repo', last: 7 });
    t.push({ type: 'state', system: fs, fields: [{ name: 'cwd', type: 'text' }] });
    expect(t.store.stateOf(run)).toEqual({ last: 7 });
    // a reconnect reads the declared fields again
    await t.store.refresh();
    expect(t.api.state.calls).toHaveLength(2);
    expect(t.store.stateOf(run)).toEqual({ cwd: '/repo' });
  });

  it("forgets the last turn's controls when a new turn starts, so Stop offers Cancel again", async () => {
    const t = thread();
    await t.store.open();
    t.push({ type: 'controls', controls: { pause: false, cancel: false, uncancellable: [], undoLastTurn: true } });
    expect(t.store.controls.value?.cancel).toBe(false);
    await t.store.send({ parts: [{ type: 'text', text: 'again' }] });
    expect(t.store.controls.value).toBeUndefined();
    t.push({ type: 'controls', controls: { pause: false, cancel: false, uncancellable: [], undoLastTurn: true } });
    await t.store.invoke('fs/bash', { command: 'sleep 5' });
    expect(t.store.controls.value).toBeUndefined();
  });

  it('waits on no agent for a fn the person ran: no pending answer while it runs, nothing running once it ends, missed events or not', async () => {
    const t = thread();
    await t.store.open();
    const turn = TurnId.parse('trn_inv');
    const ran = RunId.parse('run_inv');
    const invocation = message({ id: 'msg_inv', turn, parts: [{ type: 'invocation', run: ran, fn: 'hub/plan' }], runs: [ran] });
    expect(await t.store.invoke(QualifiedName.parse('hub/plan'), { description: 'a game system' })).toBe(ran);
    expect(t.store.awaiting.value).toBeUndefined();
    t.push({ type: 'message', message: invocation });
    t.push({ type: 'session', session: session({ status: 'running' }) });
    // the run goes on (Stop can still stop it), but no agent answers it: no pending answer, no status line
    expect(t.store.running.value).toBe(true);
    expect(t.store.liveTurn.value).toBe(turn);
    expect(t.store.answering.value).toBeUndefined();
    // the run ended while this browser heard nothing (a hidden tab, a dropped socket): catching up leaves nothing running
    t.api.session = fakeCaller<'session'>(() => Promise.resolve(session({ status: 'idle' })));
    t.api.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [invocation] }));
    await t.store.refresh();
    expect(t.store.running.value).toBe(false);
    expect(t.store.answering.value).toBeUndefined();
    // the person speaks: the agent's turn shows its pending answer as usual
    const sent = message({ id: 'msg_ask', turn: TurnId.parse('trn_ask'), parts: [{ type: 'text', text: 'What did it plan?' }] });
    t.api.send = fakeCaller<'send'>(() => Promise.resolve({ turn: sent.turn, message: sent }));
    await t.store.send({ parts: [{ type: 'text', text: 'What did it plan?' }] });
    t.push({ type: 'message', message: sent });
    expect(t.store.answering.value).toBe(sent.turn);
  });

  it('shows a run moved to the background by the hub live, until it settles', async () => {
    const t = thread();
    await t.store.open();
    const run = RunId.parse('run_sleep');
    t.push({ type: 'run', run, fn: 'fs/bash', update: { type: 'status', status: 'running' } });
    expect(t.store.background.value).toHaveLength(0);
    t.push({ type: 'run', run, fn: 'fs/bash', update: { type: 'background' } });
    expect(t.store.background.value.map((r) => r.id)).toEqual([run]);
    t.push({ type: 'run', run, fn: 'fs/bash', update: { type: 'status', status: 'done' } });
    expect(t.store.background.value).toHaveLength(0);
  });

  it('"Wait for these": the next message names the background runs to wait for, no answer is awaited until the hub sends it, and it can be sent now', async () => {
    const t = thread();
    await t.store.open();
    const run = RunId.parse('run_plan');
    t.push({ type: 'run', run, fn: 'hub/plan', update: { type: 'status', status: 'running' } });
    t.push({ type: 'run', run, fn: 'hub/plan', update: { type: 'background' } });
    t.store.waitForBackground.value = true;
    expect(await t.store.send({ parts: [{ type: 'text', text: 'Then email it' }] })).toBe(true);
    expect(t.api.send.calls[0]?.[0]).toMatchObject({ waitFor: [run] });
    const held = t.store.messages.value.at(-1);
    expect(held?.hold).toEqual({ runs: [run], state: 'waiting' });
    expect(t.store.waitingMessage.value?.id).toBe(held?.id);
    expect(t.store.awaiting.value).toBeUndefined();
    // the switch is for one message
    expect(t.store.waitForBackground.value).toBe(false);
    await t.store.send({ parts: [{ type: 'text', text: 'And another' }] });
    expect(t.api.send.calls[1]?.[0].waitFor).toBeUndefined();
    // the person sends it now: its answer is awaited
    if (held === undefined) { throw new Error('no held message'); }
    expect(await t.store.hold(held.turn, 'now')).toBe(true);
    expect(t.api.hold.calls[0]?.[0]).toEqual({ session: S1, turn: held.turn, action: 'now' });
    expect(t.store.awaiting.value).toBe(held.turn);
  });

  it('awaits the answer of a held message once the hub sends it, and drops the bar when it is called off', async () => {
    const t = thread();
    await t.store.open();
    const held = message({ id: 'msg_held', turn: TurnId.parse('trn_held'), hold: { runs: [RunId.parse('run_a')], state: 'waiting' } });
    t.push({ type: 'message', message: held });
    expect(t.store.waitingMessage.value?.id).toBe(held.id);
    t.push({ type: 'message', message: { ...held, hold: { runs: [RunId.parse('run_a')], state: 'sent', at: T0 } } });
    expect(t.store.awaiting.value).toBe(held.turn);
    expect(t.store.waitingMessage.value).toBeUndefined();
    const other = message({ id: 'msg_off', turn: TurnId.parse('trn_off'), hold: { runs: [RunId.parse('run_b')], state: 'waiting' } });
    t.push({ type: 'message', message: other });
    t.push({ type: 'message', message: { ...other, hold: { runs: [RunId.parse('run_b')], state: 'cancelled', at: T0 } } });
    expect(t.store.waitingMessage.value).toBeUndefined();
    expect(t.store.awaiting.value).toBe(held.turn);
  });

  it('sends once while a send is in flight, and says why when it fails', async () => {
    const t = thread();
    await t.store.open();
    const parts = [{ type: 'text' as const, text: 'hi' }];
    const [first, second] = await Promise.all([t.store.send({ parts }), t.store.send({ parts })]);
    expect([first, second]).toEqual([true, false]);
    expect(t.api.send.calls).toHaveLength(1);
    expect(t.store.awaiting.value).toBeDefined();
    t.api.send = failingCaller<'send'>(new ApiError(500, 'down', undefined));
    expect(await t.store.send({ parts })).toBe(false);
    expect(t.store.problem.value).toContain('hub');
  });

  it('retries an answer, and edits by undoing every later turn first', async () => {
    const t = thread();
    const q1 = message({ turn: 'trn_q1', parts: [{ type: 'text', text: 'first' }] });
    const a1 = message({ turn: 'trn_q1', role: 'assistant', author: 'act_agent' });
    const q2 = message({ turn: 'trn_q2', parts: [{ type: 'text', text: 'second' }] });
    const a2 = message({ turn: 'trn_q2', role: 'assistant', author: 'act_agent' });
    t.api.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [a2, q2, a1, q1] }));
    await t.store.open();
    expect(t.store.turnsFrom(q1.id)).toEqual(['trn_q2', 'trn_q1']);
    expect(await t.store.retry(TurnId.parse('trn_q2'))).toBe(true);
    expect(t.api.undoTurn.calls.at(-1)?.[0]).toEqual({ turn: 'trn_q2' });
    expect(t.api.send.calls.at(-1)?.[0].parts).toEqual([{ type: 'text', text: 'second' }]);
    const summaryOfEdit = await t.store.editResend(q1.id, [{ type: 'text', text: 'first, edited' }]);
    // the retried turn's new message is newest, so the edit undoes it too, newest first
    expect(summaryOfEdit?.reports.map((r) => r.turn).slice(-2)).toEqual(['trn_q2', 'trn_q1']);
    expect(summaryOfEdit?.reports).toHaveLength(3);
    expect(t.api.send.calls.at(-1)?.[0].parts).toEqual([{ type: 'text', text: 'first, edited' }]);
    expect(undoSummary([]).undone).toBe(0);
  });

  it('reads the controls on open, offers Continue only when the hub says the last turn can carry on, and continues it', async () => {
    const t = thread();
    const q = message({ turn: 'trn_q1', parts: [{ type: 'text', text: 'Create a place to track tasks' }] });
    const a = message({ turn: 'trn_q1', role: 'assistant', author: 'act_agent', status: 'failed' });
    t.api.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [a, q] }));
    t.api.controls = fakeCaller<'controls'>(() => Promise.resolve({ pause: false, cancel: false, uncancellable: [], undoLastTurn: true, continueLastTurn: true }));
    await t.store.open();
    await vi.waitFor(() => { expect(t.store.canContinue.value).toBe(true); });
    expect(t.api.controls.calls[0]?.[0]).toEqual({ session: S1 });
    expect(await t.store.continueLast()).toBe(true);
    expect(t.api.continueTurn.calls.at(-1)?.[0]).toEqual({ turn: 'trn_q1' });
    // continuing never undoes or sends anything: the same turn carries on
    expect(t.api.undoTurn.calls).toHaveLength(0);
    expect(t.api.send.calls).toHaveLength(0);
    t.push({ type: 'controls', controls: { pause: true, cancel: true, uncancellable: [], undoLastTurn: false, continueLastTurn: false } });
    expect(t.store.canContinue.value).toBe(false);
    t.api.continueTurn = failingCaller<'continueTurn'>(new ApiError(409, 'Only the last turn of the session can continue.', undefined));
    expect(await t.store.continueTurn(TurnId.parse('trn_q1'))).toBe(false);
    expect(t.store.problem.value).not.toBe('');
  });

  it('offers no Continue while the controls are unknown or say no', async () => {
    const t = thread();
    t.api.controls = failingCaller<'controls'>(new ApiError(500, 'down', undefined));
    await t.store.open();
    expect(t.store.canContinue.value).toBe(false);
    t.push({ type: 'controls', controls: { pause: false, cancel: false, uncancellable: [], undoLastTurn: true } });
    expect(t.store.canContinue.value).toBe(false);
  });

  it('answers yes for the person when a run they approved asks to go ahead: approving runs it', async () => {
    const t = thread();
    await t.store.open();
    const waiting = approval({ run: 'run_ok' });
    t.push({ type: 'approval', approval: waiting });
    await t.store.approve(waiting.id, true, 'once');
    const confirm = handlerCall({ run: 'run_ok' });
    t.push({ type: 'handler', call: confirm });
    expect(t.store.handlers.value).toEqual([]);
    expect(t.api.answer.calls[0]?.[0]).toEqual({ call: confirm.id, value: true });
    // a question from a run nobody approved here still asks
    t.push({ type: 'handler', call: handlerCall({ run: 'run_other' }) });
    expect(t.store.handlers.value).toHaveLength(1);
  });

  it('approves at once, putting it back if the hub refuses; follows deliveries to their result', async () => {
    const t = thread();
    await t.store.open();
    const waiting = approval();
    t.push({ type: 'approval', approval: waiting });
    expect(await t.store.approve(waiting.id, true, 'session')).toBe(true);
    expect(t.api.approve.calls[0]?.[0]).toEqual({ approval: waiting.id, approve: true, remember: 'session' });
    t.push({ type: 'approval', approval: waiting });
    t.api.approve = failingCaller<'approve'>(new Error('no'));
    expect(await t.store.approve(waiting.id, false, 'once', 'not now')).toBe(false);
    expect(t.store.approvals.value).toHaveLength(1);

    const delivery = DeliveryId.parse('dlv_1');
    const seen: string[] = [];
    const result = t.store.follow(delivery, (status) => { seen.push(status); });
    t.push({ type: 'delivery', delivery: { id: delivery, status: 'delivered' } });
    t.push({ type: 'delivery', delivery: { id: delivery, status: 'done', result: { ok: true } } });
    await expect(result).resolves.toEqual({ ok: true });
    expect(seen).toEqual(['delivered', 'done']);
    const failed = t.store.follow(DeliveryId.parse('dlv_2'), () => undefined);
    t.push({ type: 'delivery', delivery: { id: DeliveryId.parse('dlv_2'), status: 'expired' } });
    await expect(failed).rejects.toThrow('expired');
  });

  it('loads older pages without duplicates, and throttles typing reports', async () => {
    const t = thread();
    const a = message();
    const b = message();
    t.api.messages = fakeCaller<'messages'>(({ cursor }) => Promise.resolve(cursor === undefined ? { items: [b], cursor: 'older' } : { items: [b, a] }));
    await t.store.open();
    await t.store.loadOlder();
    expect(t.store.messages.value.map((m) => m.id)).toEqual([a.id, b.id]);
    expect(t.store.beginning.value).toBe(true);
    // opening reports the person as looking; typing is throttled, a change goes at once
    t.store.reportPresence({ typing: true });
    t.store.reportPresence({ typing: true });
    t.store.reportPresence({ typing: false });
    expect(t.api.presence.calls.map((c) => [c[0].typing, c[0].focused])).toEqual([[false, true], [true, true], [false, true]]);
  });

  it('follows the page being visible for presence, not the composer focus', async () => {
    let visible = true;
    const listeners = new Set<() => void>();
    const looking = { now: () => visible, watch: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
    const channel = fakeSessionEvents();
    const api = fakeChatApi();
    const store = new ThreadStore(S1, {
      api, events: channel.subscribe, clock: () => T0, client: () => ({ timeZone: 'UTC', locale: 'en', now: T0 }), me: () => session().owner, changed: vi.fn(), looking,
    }, { page: 2, runsOnOpen: 10, typingFor: 1_000, presenceEvery: 3_000 });
    await store.open();
    // clicking a button away from the composer changes nothing: the person is still looking
    store.reportPresence({ typing: false });
    visible = false;
    for (const listener of listeners) { listener(); }
    visible = true;
    for (const listener of listeners) { listener(); }
    store.close();
    expect(api.presence.calls.map((c) => c[0].focused)).toEqual([true, false, true, false]);
    expect(listeners.size).toBe(0);
  });
});

describe('ComposerStore', () => {
  const make = (store = memoryStore(), caps: ChatCapabilities | undefined = capabilities()) => {
    const api = fakeChatApi();
    return { api, store, composer: new ComposerStore({ session: S1, store, api, capabilities: () => caps, uploads: new UploadQueue(api, fakeSender(), fakePreviews) }, { delay: 50, perProvider: 6, max: 24 }) };
  };

  it('keeps the draft per session across a reload', async () => {
    const { composer, store } = make();
    composer.input('half a thought', 14);
    composer.setReply(MessageId.parse('msg_9'));
    await nextTick();
    expect(store.data.has(draftKey(S1))).toBe(true);
    const again = make(store).composer;
    expect(again.text.value).toBe('half a thought');
    expect(again.replyTo.value).toBe('msg_9');
    again.clear();
    await nextTick();
    expect(store.data.has(draftKey(S1))).toBe(false);
  });

  it('searches mentions after a pause and inserts a chip; deleting the chip drops it', async () => {
    vi.useFakeTimers();
    const { composer, api } = make();
    composer.input('see @harn', 9);
    await nextTick();
    expect(composer.pickerOpen.value).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(api.mentions.calls[0]?.[0]).toEqual({ session: S1, provider: 'fs/files', query: 'harn' });
    expect(composer.pickerItems.value[0]?.kind).toBe('mention');
    composer.pick();
    expect(composer.text.value).toBe('see @harn.md ');
    expect(composer.mentions.value).toHaveLength(1);
    expect(composer.outgoing()?.parts).toEqual([{ type: 'text', text: 'see ' }, { type: 'mention', provider: 'fs/files', label: 'harn.md', target: { path: 'docs/harn.md' } }]);
    composer.input('see ', 4);
    expect(composer.mentions.value).toEqual([]);
  });

  it('offers commands and fns only when the hub does, and opens the ! form', async () => {
    const { composer } = make();
    composer.input('/tr', 3);
    await nextTick();
    expect(composer.pickerItems.value.map((i) => i.kind)).toEqual(['command']);
    composer.pick();
    expect(composer.text.value).toBe('/tree ');
    expect(composer.hint.value?.command.name).toBe('tree');
    composer.input('!ed', 3);
    await nextTick();
    composer.movePicker(1);
    composer.pick();
    expect(composer.invoking.value?.fn).toBe('fs/edit');
    expect(composer.text.value).toBe('');

    const none = make(memoryStore(), capabilities({ mentions: [], commands: [], invocations: [] })).composer;
    none.input('@x /y', 2);
    expect(none.cue.value).toBeUndefined();
  });

  it('shows a command that can’t run now but never puts it in the draft', async () => {
    const off = { name: 'gollum', context: QualifiedName.parse('memory/gollum'), args: [], description: 'Talk like Gollum', unavailable: 'memory has never connected' };
    const { composer } = make(memoryStore(), capabilities({ commands: [off] }));
    composer.input('/gol', 4);
    await nextTick();
    expect(composer.pickerItems.value).toMatchObject([{ kind: 'command', command: { unavailable: 'memory has never connected' } }]);
    composer.pick();
    expect(composer.text.value).toBe('/gol');
  });

  it('closes the picker on Escape until the caret leaves the cue, and edits a message in place', async () => {
    const { composer } = make();
    composer.input('/', 1);
    await nextTick();
    composer.dismissPicker();
    expect(composer.pickerOpen.value).toBe(false);
    composer.startEdit(MessageId.parse('msg_e'), 'old words', []);
    expect([composer.editing.value, composer.text.value, composer.caretRequest.value]).toEqual(['msg_e', 'old words', 9]);
    const snap = composer.snapshot();
    composer.clear('keep');
    composer.restore(snap);
    expect(composer.text.value).toBe('old words');
    composer.cancelEdit();
    expect(composer.editing.value).toBeUndefined();
  });
});

describe('sendDraft', () => {
  it('empties the box at once, keeps files until sent, and puts it all back on failure', async () => {
    const chat = fakeChat();
    const t = chat.chat.thread(S1);
    await t.open();
    const composer = chat.chat.composer(S1);
    composer.input('hello', 5);
    composer.uploads.add([new File(['abc'], 'a.txt', { type: 'text/plain' })]);
    await flush();
    chat.api.send = failingCaller<'send'>(new ApiError(503, 'later', undefined));
    const failed = await sendDraft(t, composer);
    expect(failed.ok).toBe(false);
    expect(composer.text.value).toBe('hello');
    expect(composer.uploads.items.value).toHaveLength(1);
    chat.api.send = fakeChatApi().send;
    const sent = await sendDraft(t, composer);
    expect(sent).toEqual({ ok: true, value: { moved: 0, undone: undefined } });
    expect(chat.api.send.calls[0]?.[0].parts.map((p) => p.type)).toEqual(['text', 'file']);
    expect([composer.text.value, composer.uploads.items.value.length]).toEqual(['', 0]);
  });
});

describe('sendDraft editing', () => {
  it('undoes from the edited message on and sends the edit, or puts the edit back when the undo is refused', async () => {
    const chat = fakeChat();
    const asked = message({ id: 'msg_e', turn: 'trn_e', parts: [{ type: 'text', text: 'first try' }] });
    chat.api.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [asked] }));
    const t = chat.chat.thread(S1);
    await t.open();
    const composer = chat.chat.composer(S1);
    chat.api.undoTurn = failingCaller<'undoTurn'>(new ApiError(409, 'busy', undefined));
    composer.startEdit(asked.id, 'second try', []);
    const refused = await sendDraft(t, composer);
    expect(refused.ok).toBe(false);
    expect([composer.text.value, composer.editing.value]).toEqual(['second try', asked.id]);
    expect(chat.api.send.calls).toHaveLength(0);

    chat.api.undoTurn = fakeChatApi().undoTurn;
    const sent = await sendDraft(t, composer);
    expect(sent).toMatchObject({ ok: true, value: { moved: 0, undone: { undone: 0 } } });
    expect(chat.api.undoTurn.calls.map((c) => c[0])).toEqual([{ turn: 'trn_e' }]);
    expect(chat.api.send.calls.at(-1)?.[0].parts).toEqual([{ type: 'text', text: 'second try' }]);
    expect([composer.text.value, composer.editing.value]).toEqual(['', undefined]);
  });

  it('refuses a second send while one is on its way, and shows the first as pending until the hub has it', async () => {
    const chat = fakeChat();
    const t = chat.chat.thread(S1);
    await t.open();
    const composer = chat.chat.composer(S1);
    let settle: () => void = () => undefined;
    const real = chat.api.send;
    chat.api.send = fakeCaller<'send'>((body) => new Promise((resolve) => { settle = () => { void real.call(body).then(resolve); }; }));
    composer.input('one', 3);
    const first = sendDraft(t, composer);
    expect(t.pending.value?.parts).toEqual([{ type: 'text', text: 'one' }]);
    composer.input('two', 3);
    expect(await sendDraft(t, composer)).toEqual({ ok: false, problem: '' });
    settle();
    expect((await first).ok).toBe(true);
    expect(t.pending.value).toBeUndefined();
    expect(t.messages.value.map((m) => m.parts)).toEqual([[{ type: 'text', text: 'one' }]]);
  });

  it('swaps the pending copy for the hub\'s echo of it at once, so a sent message never shows twice', async () => {
    const t = thread();
    await t.store.open();
    let settle: () => void = () => undefined;
    const real = t.api.send;
    t.api.send = fakeCaller<'send'>((body) => new Promise((resolve) => { settle = () => { void real.call(body).then(resolve); }; }));
    const sending = t.store.send({ parts: [{ type: 'text', text: 'hello' }] });
    const clientId = t.api.send.calls[0]?.[0].clientId;
    expect(clientId).toEqual(expect.any(String));
    const echo = message({ id: MessageId.parse('msg_echo'), parts: [{ type: 'text', text: 'hello' }] });
    // someone else's message (another tab's send) leaves this one pending
    t.push({ type: 'message', message: message({ id: MessageId.parse('msg_other'), parts: [{ type: 'text', text: 'hi' }] }), clientId: 'another-tab' });
    expect(t.store.pending.value?.clientId).toBe(clientId);
    // the hub's live event for this send arrives before the send answers: shown once, as the real message
    t.push({ type: 'message', message: echo, ...(clientId === undefined ? {} : { clientId }) });
    expect(t.store.pending.value).toBeUndefined();
    expect(t.store.messages.value.filter((m) => m.id === echo.id)).toHaveLength(1);
    settle();
    expect(await sending).toBe(true);
  });
});

describe('RendererHub views', () => {
  const log = system('log', { description: 'A log.' }).with({
    kinds: { tail: kind({ description: 'A tail.', applicability: 'Reads.', payload: g.obj({}) }) },
    fns: { stamp: fn({ description: 'Stamp.', args: g.obj({ at: g.timestamp() }), returns: g.obj({ at: g.timestamp() }), state: g.obj({ since: g.timestamp() }) }) },
    attachments: { card: attachment({ description: 'A card.', data: g.obj({ at: g.timestamp() }) }) },
  });
  const Stamp = (view: FnViewOf<typeof log, 'stamp'>) => h('time', view.args.at.toISOString());
  const Tail = (view: FnView<UntypedFn>) => h('pre', JSON.stringify(view.args));
  const Card = (view: AttachmentViewOf<typeof log, 'card'>) => h('time', view.data.at.toISOString());
  const at = '2026-11-07T10:00:00.000Z';

  async function hubWithLog(): Promise<RendererHub> {
    const hub = new RendererHub({ thread: () => undefined, online: () => true, load: (runtime) => { runtime.register(client(log, { fns: { stamp: Stamp }, kinds: { tail: Tail }, attachments: { card: Card } })); return Promise.resolve(); } });
    await hub.sync(capabilities({ clients: [{ system: 'log', url: '/clients/log.js', hash: 'h1' }] }).clients);
    return hub;
  }

  it("builds a run's view decoded with its fn's types: shown status, outcome, progress and state", async () => {
    const hub = await hubWithLog();
    const id = RunId.parse('run_s');
    expect(hub.fnView(emptyRun(id, QualifiedName.parse('log/stamp')), {})).toBeUndefined();
    const done: RunView = { ...emptyRun(id, QualifiedName.parse('log/stamp'), 'done'), kind: 'native', args: { at }, outcome: { status: 'done', result: { at } }, progress: { fraction: 1 } };
    const view = hub.fnView(done, { since: at });
    expect(view?.component).toBe(Stamp);
    expect(view?.props).toMatchObject({ run: id, status: 'done', args: { at: new Date(at) }, result: { at: new Date(at) }, state: { since: new Date(at) }, progress: { fraction: 1 } });
    const failed: RunView = { ...emptyRun(id, QualifiedName.parse('log/stamp'), 'failed'), kind: 'native', args: { at }, errors: [{ attempt: 1, error: { class: 'fatal', message: 'It broke.' }, cost: 0, at: T0 }] };
    expect(hub.fnView(failed, {})?.props.error).toMatchObject({ message: 'It broke.' });
  });

  it("falls back to its kind's renderer for a fn with none, and to nothing for a native fn of an unknown system", async () => {
    const hub = await hubWithLog();
    const other: RunView = { ...emptyRun(RunId.parse('run_o'), QualifiedName.parse('other/report'), 'running'), kind: QualifiedName.parse('log/tail'), args: { at } };
    expect(hub.fnView(other, {})?.component).toBe(Tail);
    expect(hub.fnView(other, {})?.props.args).toEqual({ at });
    expect(hub.fnView({ ...other, kind: 'native' }, {})).toBeUndefined();
  });

  it("builds an attachment's view decoded with its data type, and none for an unknown one", async () => {
    const hub = await hubWithLog();
    expect(hub.attachmentView({ type: 'attachment', attachment: QualifiedName.parse('log/card'), title: 'Card', data: { at } })?.props.data).toEqual({ at: new Date(at) });
    expect(hub.attachmentView({ type: 'attachment', attachment: QualifiedName.parse('log/none'), title: 'None', data: {} })).toBeUndefined();
    expect(hub.inputView('not a name')).toBeUndefined();
    expect(hub.inputView('log/Missing')).toBeUndefined();
  });

  it("draws an attachment with the build of the instance that made it when two instances of a system have different builds", async () => {
    // the newer build (the system's own) changed the card's data type; the older one, kept by instance `old`, did not
    const newer = system('log', { description: 'A log.' }).with({ attachments: { card: attachment({ description: 'A card.', data: g.obj({ at: g.timestamp(), by: g.text() }) }) } });
    const NewCard = () => h('b', 'new');
    const loads: string[] = [];
    const hub = new RendererHub({
      thread: () => undefined, online: () => true,
      load: (runtime, url) => {
        loads.push(url);
        if (url.includes('h2')) { runtime.register(client(newer, { attachments: { card: NewCard } })); } else { runtime.register(client(log, { fns: { stamp: Stamp }, kinds: { tail: Tail }, attachments: { card: Card } })); }
        return Promise.resolve();
      },
    });
    await hub.sync([
      { system: SystemName.parse('log'), url: '/clients/log/h2/index.js', hash: 'h2' },
      { system: SystemName.parse('log'), url: '/clients/log/h1/index.js', hash: 'h1', instances: [InstanceName.parse('old')] },
    ]);
    expect(loads.sort()).toEqual(['/clients/log/h1/index.js', '/clients/log/h2/index.js']);
    const part = { type: 'attachment' as const, attachment: QualifiedName.parse('log/card'), title: 'Card', data: { at } };
    // made by `old`: its own build draws it, though the system's newer build would refuse the data
    expect(hub.attachmentView({ ...part, instance: InstanceName.parse('old') })?.component).toBe(Card);
    // made by another instance, or before instances were named: the system's build, which can't draw it here
    expect(hub.attachmentView(part)).toBeUndefined();
    expect(hub.attachmentMiss(part)).toBe('unfit');
    expect(hub.attachmentView({ ...part, data: { at, by: 'me' } })?.component).toBe(NewCard);
    // the same capabilities again load nothing more
    await hub.sync([
      { system: SystemName.parse('log'), url: '/clients/log/h2/index.js', hash: 'h2' },
      { system: SystemName.parse('log'), url: '/clients/log/h1/index.js', hash: 'h1', instances: [InstanceName.parse('old')] },
    ]);
    expect(loads).toHaveLength(2);
  });

  it('loads a build once when two syncs come at once, and lets go of kept builds no instance is listed with', async () => {
    const loads: string[] = [];
    const hub = new RendererHub({ thread: () => undefined, online: () => true, load: (runtime, url) => { loads.push(url); runtime.register(client(log, { fns: { stamp: Stamp }, kinds: { tail: Tail }, attachments: { card: Card } })); return Promise.resolve(); } });
    const old = { system: SystemName.parse('log'), url: '/clients/log/h1/index.js', hash: 'h1', instances: [InstanceName.parse('old')] };
    const own = { system: SystemName.parse('log'), url: '/clients/log/h2/index.js', hash: 'h2' };
    await Promise.all([hub.sync([own, old]), hub.sync([own, old])]);
    expect(loads.sort()).toEqual(['/clients/log/h1/index.js', '/clients/log/h2/index.js']);
    const part = { type: 'attachment' as const, attachment: QualifiedName.parse('log/card'), title: 'Card', data: { at }, instance: InstanceName.parse('old') };
    expect(hub.attachmentView(part)?.component).toBe(Card);
    // the old instance is gone from the capabilities: its build is dropped, and the system's own draws what it can
    await hub.sync([own]);
    expect(hub.attachmentMiss({ ...part, data: {} })).toBe('unfit');
    await hub.sync([own, old]);
    expect(loads.filter((u) => u.includes('h1'))).toHaveLength(2);
  });

  it('says why an attachment has no renderer: no build, or a build that failed to load', async () => {
    const hub = new RendererHub({ thread: () => undefined, online: () => true, load: () => Promise.reject(new Error('bad build')) });
    const part = { type: 'attachment' as const, attachment: QualifiedName.parse('log/card'), title: 'Card', data: {} };
    expect(hub.attachmentMiss(part)).toBe('no-build');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await hub.sync([{ system: SystemName.parse('log'), url: '/clients/log/h1/index.js', hash: 'h1' }]);
    error.mockRestore();
    expect(hub.attachmentMiss(part)).toBe('failed');
  });
});

describe('UploadQueue', () => {
  it('uploads with progress, blocks sending while busy, and retries a failure', async () => {
    const api = fakeChatApi();
    const sender = fakeSender(false);
    const queue = new UploadQueue(api, sender, fakePreviews);
    queue.add([new File(['png'], 'shot.png', { type: 'image/png' })]);
    await flush();
    expect(queue.items.value[0]).toMatchObject({ status: 'uploading', progress: 0.5, preview: 'blob:preview' });
    expect(queue.busy.value).toBe(true);
    sender.finish();
    await flush();
    expect(queue.items.value[0]?.status).toBe('ready');
    expect(queue.parts.value).toEqual([{ type: 'file', ref: { hash: 'a'.repeat(64), size: 3, mime: 'text/plain' }, name: 'shot.png' }]);
    api.uploaded = failingCaller<'uploaded'>(new Error('hash failed'));
    queue.add([new File(['x'], 'b.txt')]);
    sender.finish();
    await flush();
    sender.finish();
    await flush();
    const failed = queue.items.value[1];
    expect(failed?.status).toBe('failed');
    api.uploaded = fakeChatApi().uploaded;
    if (failed !== undefined) { queue.retry(failed.id); }
    await flush();
    sender.finish();
    await flush();
    expect(queue.items.value[1]?.status).toBe('ready');
    queue.clear();
    expect(queue.items.value).toEqual([]);
  });
});

describe('VoiceStore', () => {
  it('records, uploads, transcribes; a blocked microphone says how to fix it', async () => {
    const api = fakeChatApi();
    const upload = vi.fn(() => Promise.resolve({ hash: 'b'.repeat(64), size: 3, mime: 'audio/webm' }));
    const voice = new VoiceStore({ model: new RecordedDictation(fakeRecorder(), upload, api) }, () => T0);
    expect(voice.can('model')).toBe(true);
    expect(voice.can('browser')).toBe(false);
    await voice.start('model');
    expect(voice.state.value).toBe('recording');
    expect(await voice.stop()).toBe('dictated words');
    expect(upload).toHaveBeenCalledOnce();
    expect(voice.state.value).toBe('idle');
    const denied = new VoiceStore({ model: new RecordedDictation(fakeRecorder(false), upload, api) });
    await denied.start('model');
    expect(denied.state.value).toBe('denied');
    expect(denied.problem.value).toContain('blocked');
    denied.dismiss();
    expect(denied.state.value).toBe('idle');
  });
});

describe('StreamedDictation', () => {
  /** A microphone whose pieces a test sends while it records; `refuse` rejects the start. */
  function fakePcm(refuse = false) {
    let piece: ((pcm: Uint8Array) => void) | undefined;
    const source = {
      stopped: 0, cancelled: 0,
      start: (out: (pcm: Uint8Array) => void) => {
        if (refuse) { return Promise.reject(new DOMException('no', 'NotAllowedError')); }
        piece = out;
        return Promise.resolve();
      },
      stop: () => { source.stopped++; piece?.(new Uint8Array([9])); return Promise.resolve(); },
      cancel: () => { source.cancelled++; },
      send: (bytes: number[]) => { piece?.(new Uint8Array(bytes)); },
    };
    return source;
  }
  const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

  it('streams PCM to the hub while recording, shows the text heard so far, and gives the final text on stop', async () => {
    const api = fakeChatApi();
    const pcm = fakePcm();
    const voice = new VoiceStore({ stream: new StreamedDictation(pcm, (stream, signal) => api.dictate.call(undefined, { stream, signal })) }, () => T0);
    expect(voice.can('stream')).toBe(true);
    await voice.start('stream');
    pcm.send([1, 2]);
    await tick();
    expect(voice.heard.value).toBe('word');
    pcm.send([3]);
    await tick();
    expect(voice.heard.value).toBe('word word');
    // the last piece goes when the microphone stops
    expect(await voice.stop()).toBe('Heard 3 words.');
    expect(pcm.stopped).toBe(1);
    expect(voice.heard.value).toBe('');
    expect(voice.state.value).toBe('idle');
  });

  it('sends the PCM as base64 pieces, and shows a failure when the person stops', async () => {
    const sent: string[] = [];
    const pcm = fakePcm();
    const dictation = new StreamedDictation(pcm, (stream) => (async function* () {
      for await (const piece of stream) { sent.push(piece.pcm); }
      yield* [];
      throw new Error('the model could not hear that');
    })());
    const voice = new VoiceStore({ stream: dictation }, () => T0);
    await voice.start('stream');
    pcm.send([104, 105]);
    expect(await voice.stop()).toBeUndefined();
    expect(sent).toEqual(['aGk=', 'CQ==']);
    expect(voice.state.value).toBe('failed');
    expect(voice.problem.value).toBe("Couldn't transcribe that.");
    await expect(dictation.stop()).rejects.toThrow('Not recording');
  });

  it('cancels the microphone and the call, and says a refused microphone is blocked', async () => {
    const pcm = fakePcm();
    let aborted = false;
    const voice = new VoiceStore({ stream: new StreamedDictation(pcm, (stream, signal) => (async function* () {
      signal.addEventListener('abort', () => { aborted = true; });
      for await (const piece of stream) { yield { type: 'heard' as const, text: piece.pcm }; }
    })()) }, () => T0);
    await voice.start('stream');
    pcm.send([1]);
    await tick();
    expect(voice.heard.value).toBe('AQ==');
    voice.cancel();
    expect(pcm.cancelled).toBe(1);
    expect(aborted).toBe(true);
    expect(voice.heard.value).toBe('');
    const refused = new VoiceStore({ stream: new StreamedDictation(fakePcm(true), () => (async function* () { yield* []; })()) });
    await refused.start('stream');
    expect(refused.state.value).toBe('denied');
  });

  it('records a clip instead where this browser can’t stream, and picks the way from the hub’s setting', async () => {
    const api = fakeChatApi();
    const upload = vi.fn(() => Promise.resolve({ hash: 'b'.repeat(64), size: 3, mime: 'audio/webm' }));
    const voice = new VoiceStore({ model: new RecordedDictation(fakeRecorder(), upload, api) }, () => T0);
    expect(voice.can('stream')).toBe(true);
    await voice.start('stream');
    expect(await voice.stop()).toBe('dictated words');
    expect(dictationMode({ engine: 'model', streaming: 'live' })).toBe('stream');
    expect(dictationMode({ engine: 'model', streaming: 'text' })).toBe('stream');
    expect(dictationMode({ engine: 'model', streaming: 'none' })).toBe('model');
    expect(dictationMode({ engine: 'model' })).toBe('model');
    expect(dictationMode({ engine: 'browser' })).toBe('browser');
  });

  it('reads pushed pieces in order until they end, and encodes large PCM', async () => {
    const pieces = new Pieces<number>();
    pieces.push(1);
    const read = (async () => { const out: number[] = []; for await (const n of pieces) { out.push(n); } return out; })();
    await tick();
    pieces.push(2);
    pieces.end();
    pieces.push(3);
    expect(await read).toEqual([1, 2]);
    expect(atob(base64(new Uint8Array(0x9000).fill(65))).length).toBe(0x9000);
  });
});

describe('SpeechDictation', () => {
  it('shows what the browser guesses while the person speaks, keeping only final results', async () => {
    const recognizer: SpeechRecognizer = {
      lang: '', continuous: false, interimResults: false, onresult: null, onerror: null, onend: null,
      start: () => undefined, stop: () => { recognizer.onend?.(); }, abort: () => undefined,
    };
    const voice = new VoiceStore({ browser: new SpeechDictation(() => recognizer) }, () => T0);
    await voice.start('browser');
    expect(recognizer.interimResults).toBe(true);
    recognizer.onresult?.({ results: [Object.assign([{ transcript: 'water the' }], { isFinal: true }), Object.assign([{ transcript: 'tomat' }], { isFinal: false })] });
    expect(voice.heard.value).toBe('water the tomat');
    expect(await voice.stop()).toBe('water the');
  });
});

describe('SpeechDictation', () => {
  /** A recognizer that hears `words` when stopped, or fails with `error` when started. */
  function fakeSpeech(words: readonly string[], error?: string): SpeechRecognizer & { lang: string } {
    const recognizer: SpeechRecognizer & { lang: string } = {
      lang: '', continuous: false, interimResults: true, onresult: null, onerror: null, onend: null,
      start: () => { if (error !== undefined) { recognizer.onerror?.({ error }); } },
      stop: () => {
        recognizer.onresult?.({ results: words.map((transcript) => Object.assign([{ transcript }], { isFinal: true })) });
        recognizer.onend?.();
      },
      abort: () => { recognizer.onend?.(); },
    };
    return recognizer;
  }

  it('hears speech in the browser with no upload and no model call, in the role’s language', async () => {
    const api = fakeChatApi();
    const recognizer = fakeSpeech(['open the', ' readme ']);
    const voice = new VoiceStore({ browser: new SpeechDictation(() => recognizer) }, () => T0);
    await voice.start('browser', 'en-GB');
    expect(recognizer.lang).toBe('en-GB');
    expect(recognizer.continuous).toBe(true);
    expect(voice.state.value).toBe('recording');
    expect(await voice.stop()).toBe('open the readme');
    expect(api.transcribe.calls).toEqual([]);
    expect(voice.state.value).toBe('idle');
  });

  it('says the microphone is blocked when speech is refused, and that an engine this browser lacks can’t run', async () => {
    const voice = new VoiceStore({ browser: new SpeechDictation(() => fakeSpeech([], 'not-allowed')) });
    await voice.start('browser');
    expect(voice.state.value).toBe('denied');
    const none = new VoiceStore({});
    await none.start('browser');
    expect(none.state.value).toBe('failed');
    expect(none.problem.value).toContain('speech');
  });
});

describe('DraftSuggestions', () => {
  it('asks through its caller (whose debounce and lastOnly make only the newest draft count), best first, and not for short drafts or commands', async () => {
    const api = fakeChatApi();
    const answers = supersedingAnswers<Suggestion[]>();
    const caller = { ...fakeCaller<'suggest'>(() => answers.next([
      { kind: 'fn', name: 'fs/read_file', description: 'Read', score: 0.4 }, { kind: 'context', name: 'fs/readme', description: 'Docs', score: 0.9 },
    ])), cancel: answers.cancel };
    api.suggest = caller;
    const suggest = new DraftSuggestions(api, S1, { minLength: 5, limit: 6 });
    suggest.update('hi');
    suggest.update('/tree src please');
    expect(caller.calls).toHaveLength(0);
    suggest.update('read the');
    suggest.update('read the docs');
    suggest.update('read the docs ');
    expect(caller.calls.map((c) => c[0].text)).toEqual(['read the', 'read the docs']);
    expect(suggest.loading.value).toBe(true);
    await answers.settle();
    await flush();
    expect(suggest.items.value.map((s) => s.name)).toEqual(['fs/readme', 'fs/read_file']);
    expect(suggest.loading.value).toBe(false);
    suggest.update('read');
    expect(suggest.items.value).toEqual([]);
    api.suggest = failingCaller<'suggest'>(new ApiError(500, 'boom', undefined));
    suggest.update('read the docs again');
    await flush();
    expect(suggest.items.value).toEqual([]);
    expect(suggest.loading.value).toBe(false);
  });
});

describe('Inspector', () => {
  it('loads a run, a resource, and a turn’s tree and LLM calls; the open tree refreshes after changes pause', async () => {
    vi.useFakeTimers();
    const api = fakeChatApi();
    const answers = supersedingAnswers<TreeNode>();
    const refreshes = { ...fakeCaller<'tree'>(() => answers.next(tree())), cancel: answers.cancel };
    api.treeRefresh = refreshes;
    const inspector = new Inspector(api);
    await inspector.openRun(RunId.parse('run_x'));
    expect(inspector.run.value.value?.id).toBe('run_x');
    await inspector.openResource(ResourceUri.parse('file:///docs/harness.md'));
    expect(inspector.resource.value.value?.text).toEqual({ inline: '# Harness' });
    const calls = await inspector.loadTurn(TurnId.parse('trn_1'));
    expect(calls.map((c) => c.id)).toEqual(['llm_1']);
    inspector.refreshTree();
    inspector.refreshTree();
    await answers.settle();
    await flush();
    expect(refreshes.calls).toHaveLength(2);
    expect(inspector.tree.problem.value).toBe('');
    expect(inspector.tree.value.value).toEqual(tree());
    api.tree = failingCaller<'tree'>(new ApiError(404, 'gone', undefined));
    await inspector.openTree(TurnId.parse('trn_2'));
    expect(inspector.tree.problem.value).toBe("That isn't there any more.");
    inspector.closeTree();
    expect(inspector.tree.value.value).toBeUndefined();
    expect(tree().children).toEqual([]);
  });
});

describe('small stores', () => {
  it('folds finished cards by default, and remembers a toggled card for its kind, saved for the person on the hub', async () => {
    const api = fakeChatApi();
    const store = memoryStore();
    const prefs = new ViewPrefsStore(api, store);
    const collapse = new CollapseStore(prefs);
    const a = { id: RunId.parse('run_a'), fn: 'fs/bash', status: 'running' } as const;
    const b = { id: RunId.parse('run_b'), fn: 'fs/bash', status: 'done' } as const;
    expect(collapse.isCollapsed(a)).toBe(false);
    expect(collapse.isCollapsed(b)).toBe(true);
    expect(collapse.isCollapsed({ ...b, status: 'failed' })).toBe(false);
    expect(collapse.isCollapsed({ ...b, status: 'awaiting-approval' })).toBe(false);
    // folding one Bash row folds every Bash row that wasn't touched, and the choice is the person's, on the hub
    collapse.set(b.id, false, fnKind('fs/bash'));
    await Promise.resolve();
    expect(api.setMyChatView.calls.at(-1)).toEqual([{ cards: { 'fn:fs/bash': 'open' } }]);
    expect(collapse.isCollapsed({ ...b, id: RunId.parse('run_c') })).toBe(false);
    collapse.setAll([{ key: a.id, kind: fnKind('fs/bash') }, { key: 'group-1', kind: GROUP_KIND }], true);
    // a call waiting on the person is never folded by its kind's choice
    expect(collapse.isCollapsed({ ...b, id: RunId.parse('run_d'), status: 'awaiting-approval' })).toBe(false);
    // another device: the same person's choices come from the hub
    const elsewhere = new CollapseStore(new ViewPrefsStore(api, memoryStore()));
    expect(elsewhere.isCollapsed({ ...b, id: RunId.parse('run_e') })).toBe(true);
    expect(elsewhere.groupStarts(false)).toBe(false);
    const prefsThere = new ViewPrefsStore(api, memoryStore());
    await prefsThere.load();
    expect(new CollapseStore(prefsThere).groupStarts(false)).toBe(true);
    expect(new CollapseStore(prefsThere).isCollapsed({ ...a, id: RunId.parse('run_f'), status: 'failed' })).toBe(true);
  });

  it('shows a preference change at once and puts it back when the hub refuses it', async () => {
    const api = fakeChatApi();
    const prefs = new ViewPrefsStore(api, memoryStore());
    // someone who never chose sees diffs collapsed to their one line
    expect(prefs.diffs).toBe('collapsed');
    const saving = prefs.setDiffs('summary');
    expect(prefs.diffs).toBe('summary');
    await saving;
    expect(prefs.diffs).toBe('summary');
    api.setMyChatView = failingCaller<'setMyChatView'>(new ApiError(500, 'down', undefined));
    await prefs.setDiffs('collapsed');
    expect(prefs.diffs).toBe('summary');
  });

  it('fetches a mention card once, and reads a failure as unavailable', async () => {
    const api = fakeChatApi();
    const cards = new MentionCards(api);
    await cards.load(S1, 'fs/files', { path: 'a' });
    await cards.load(S1, 'fs/files', { path: 'a' });
    expect(api.mentionHover.calls).toHaveLength(1);
    expect(cards.card('fs/files', { path: 'a' }).hover?.title).toBe('harness.md');
    api.mentionHover = failingCaller<'mentionHover'>(new ApiError(0, 'offline', undefined));
    await cards.load(S1, 'fs/files', { path: 'b' });
    expect(cards.card('fs/files', { path: 'b' }).problem).toContain('reach');
  });

  it('loads each system build once per hash and marks failures', async () => {
    const load = vi.fn((_runtime: unknown, url: string) => (url.includes('bad') ? Promise.reject(new Error('404')) : Promise.resolve()));
    const share = vi.fn(() => Promise.resolve());
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const hub = new RendererHub({ thread: () => undefined, online: () => true, load, share });
    const clients = capabilities({ clients: [{ system: 'fs', url: '/clients/fs.js', hash: 'h1' }, { system: 'notes', url: '/clients/bad.js', hash: 'h1' }] }).clients;
    await hub.sync(clients);
    await hub.sync(clients);
    expect(load).toHaveBeenCalledTimes(2);
    expect(share).toHaveBeenCalledOnce();
    expect([hub.status.value.get('fs'), hub.status.value.get('notes')]).toEqual(['ready', 'failed']);
    expect(hub.runtime.fnRenderer('fs/bash')).toBeUndefined();
    expect(hub.runtime.systemClient('fs').online).toBe(true);
    error.mockRestore();
  });
});

describe('RendererHub bridge', () => {
  const notes = system('notes', { description: 'Notes.' }).with({
    actions: { echo: action({ description: 'Echo the text.', input: g.obj({ text: g.text() }), returns: g.text() }) },
  });
  const hubFor = (t: ReturnType<typeof thread>) => new RendererHub({
    thread: () => t.store, online: (name) => name === 'notes',
    load: (runtime) => { runtime.register(client(notes, {})); return Promise.resolve(); },
  });

  it("sends a renderer's action through the open thread and follows its delivery to the result", async () => {
    const t = thread();
    await t.store.open();
    const hub = hubFor(t);
    await hub.sync(capabilities({ clients: [{ system: 'notes', url: '/clients/notes.js', hash: 'h1' }] }).clients);
    const notesClient = hub.runtime.systemClient('notes');
    expect(notesClient.online).toBe(true);
    const sent = notesClient.send['echo']?.({ text: 'hi' });
    expect(sent).toBeDefined();
    if (sent === undefined) { return; }
    await flush();
    expect(t.api.act.calls[0]?.[0]).toMatchObject({ session: S1, system: 'notes', action: 'echo', input: { text: 'hi' } });
    expect(sent.id).toBe('dlv_act');
    t.push({ type: 'delivery', delivery: { id: DeliveryId.parse('dlv_act'), status: 'delivered' } });
    expect(sent.status).toBe('delivered');
    t.push({ type: 'delivery', delivery: { id: DeliveryId.parse('dlv_act'), status: 'done', result: 'hi back' } });
    await expect(sent.result).resolves.toBe('hi back');
  });

  it("submits a run's form, and fails the delivery when the hub refuses it", async () => {
    const t = thread();
    await t.store.open();
    const hub = hubFor(t);
    const run = RunId.parse('run_form');
    const form = hub.runtime.submit(run, g.obj({ answer: g.text() }), { answer: 'yes' });
    await flush();
    expect(t.api.submit.calls[0]?.[0]).toEqual({ run, value: { answer: 'yes' } });
    t.push({ type: 'delivery', delivery: { id: DeliveryId.parse('dlv_form'), status: 'done', result: null } });
    await expect(form.result).resolves.toBeUndefined();

    t.api.submit = failingCaller<'submit'>(new Error('closed'));
    const refused = hub.runtime.submit(run, g.obj({ answer: g.text() }), { answer: 'no' });
    await expect(refused.result).rejects.toThrow("Couldn't submit that.");
  });

  it('refuses actions when no chat is open', async () => {
    const hub = new RendererHub({ thread: () => undefined, online: () => false, load: (runtime) => { runtime.register(client(notes, {})); return Promise.resolve(); } });
    await hub.sync(capabilities({ clients: [{ system: 'notes', url: '/clients/notes.js', hash: 'h1' }] }).clients);
    const sent = hub.runtime.systemClient('notes').send['echo']?.({ text: 'hi' });
    await expect(sent?.result).rejects.toThrow('No chat is open.');
  });
});

describe('ChatStore', () => {
  it('keeps a few threads, and stops listening to the one it leaves', async () => {
    const { chat, sessionEvents } = fakeChat();
    await chat.open(S1);
    expect(sessionEvents.listeners(S1)).toBe(1);
    const other = SessionId.parse('ses_2');
    await chat.open(other);
    expect(sessionEvents.listeners(S1)).toBe(0);
    expect(chat.thread(other)).toBe(chat.thread(other));
    expect(chat.composer(S1)).toBe(chat.composer(S1));
    expect(chat.voice()).toBeUndefined();
    expect(fakeChat({ recorder: fakeRecorder() }).chat.voice()).toBeDefined();
    chat.leave();
    expect(chat.current.value).toBeUndefined();
    await chat.refresh();
  });

  it('refreshes the open thread after a reconnect: messages, runs and what waits on the person, missed while offline', async () => {
    const { chat, api } = fakeChat();
    await chat.open(S1);
    await flush();
    const thread = chat.thread(S1);
    expect(thread.messages.value).toEqual([]);
    // while offline: an answer arrived, its run finished, and a question was asked; no events reached the browser
    const missed = message({ role: 'assistant', author: 'act_agent', runs: ['run_missed'], parts: [{ type: 'text', text: 'Done while you were away.' }] });
    const asked = handlerCall({ run: 'run_missed' });
    api.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [missed] }));
    api.run = fakeCaller<'run'>(({ run: id }) => Promise.resolve(run({ id, status: 'waiting', session: S1 })));
    api.waiting = fakeCaller<'waiting'>(() => Promise.resolve({ approvals: [], handlers: [asked] }));
    await chat.refresh();
    await flush();
    expect(thread.messages.value.map((m) => m.id)).toEqual([missed.id]);
    expect(thread.runs.value.get(RunId.parse('run_missed'))?.status).toBe('waiting');
    expect(thread.handlers.value.map((h) => h.id)).toEqual([asked.id]);
    expect(await chat.sessionOfRun(RunId.parse('run_missed'))).toBe(S1);
  });

  it('keeps an open chat on screen when catching up fails, and shows the error only for a chat that never opened', async () => {
    const { chat, api } = fakeChat();
    const kept = message({ parts: [{ type: 'text', text: 'Still here.' }] });
    api.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [kept] }));
    await chat.open(S1);
    await flush();
    const thread = chat.thread(S1);
    api.messages = failingCaller<'messages'>(new ApiError(0, 'DISCONNECTED', undefined));
    const refreshed = chat.refresh();
    await vi.waitFor(() => { expect(thread.problem.value).toBe("Can't reach the hub. Check the connection and try again."); });
    expect(thread.status.value).toBe('ready');
    expect(thread.stale.value).toBe(true);
    expect(thread.messages.value.map((m) => m.id)).toEqual([kept.id]);
    chat.leave();
    await refreshed;
    const never = SessionId.parse('ses_never');
    await chat.open(never);
    expect(chat.thread(never).status.value).toBe('error');
  });

  it('retries the catch-up after a reconnect until it works, so a run missed while offline shows without a reload', async () => {
    const { chat, api } = fakeChat();
    await chat.open(S1);
    await flush();
    const thread = chat.thread(S1);
    const missed = message({ role: 'assistant', author: 'act_agent', runs: ['run_late'], parts: [{ type: 'text', text: 'Finished offline.' }] });
    // the hub is back but its first answers fail: the socket dropped again mid catch-up
    let failures = 2;
    api.messages = fakeCaller<'messages'>(() => (failures-- > 0 ? Promise.reject(new ApiError(0, 'DISCONNECTED', undefined)) : Promise.resolve({ items: [missed] })));
    api.run = fakeCaller<'run'>(({ run: id }) => Promise.resolve(run({ id, status: 'done', session: S1 })));
    const refreshed = chat.refresh();
    await vi.waitFor(() => { expect(thread.stale.value).toBe(true); });
    await refreshed;
    expect(api.messages.calls.length).toBe(3);
    expect(thread.stale.value).toBe(false);
    expect(thread.problem.value).toBe('');
    expect(thread.messages.value.map((m) => m.id)).toEqual([missed.id]);
    expect(thread.runs.value.get(RunId.parse('run_late'))?.status).toBe('done');
  });
});


describe('one status everywhere (Phase 1 item 3)', () => {
  it('an approval answered in the inbox clears the chat\'s card and reads its run again, and the inbox drops it when answered in a chat', async () => {
    const api = fakeChatApi();
    const waiting = approval({ run: 'run_ap' });
    api.waiting = fakeCaller<'waiting'>(() => Promise.resolve({ approvals: [waiting], handlers: [] }));
    let status: 'awaiting-approval' | 'running' = 'awaiting-approval';
    api.run = fakeCaller<'run'>(({ run: id }) => Promise.resolve(run({ id, status })));
    api.approvals = fakeCaller<'approvals'>(() => Promise.resolve([waiting]));
    const fake = fakeChat({ api });
    fake.chat.start();
    const chat = fake.chat.thread(SessionId.parse('ses_1'));
    await chat.open();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    await fake.chat.approvals.load([RunId.parse('run_ap')]);
    expect(chat.approvals.value.map((a) => a.id)).toEqual([waiting.id]);
    expect(chat.runs.value.get(RunId.parse('run_ap'))?.status).toBe('awaiting-approval');
    // the row's wait counts from the approval's raise time, as the card's does (review 3)
    expect(chat.runs.value.get(RunId.parse('run_ap'))?.raisedAt).toBe(waiting.createdAt);
    expect(fake.chat.approvals.byRun.value.has(RunId.parse('run_ap'))).toBe(true);

    // answered somewhere else: the hub tells the person on their own channel
    status = 'running';
    fake.pushUser({ type: 'approval', approval: { ...waiting, status: 'approved', decisions: [{ by: ActorId.parse(ME_ID), approve: true, remember: 'once', at: T0 }] } });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(chat.approvals.value).toEqual([]);
    expect(chat.runs.value.get(RunId.parse('run_ap'))?.status).toBe('running');
    expect(fake.chat.approvals.byRun.value.has(RunId.parse('run_ap'))).toBe(false);
    fake.chat.stop();
  });
});

const ME_ID = 'act_me';
