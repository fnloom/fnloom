/**
 * Coming back to a chat never shows an old copy: opening a chat held from before (from the Inbox, a notification or the
 * list), and the page coming back into view after it was hidden, read what the hub has now and fill in what was
 * missed: runs approved or finished elsewhere, an answer that finished while events were lost, cards decided in the Inbox.
 */
import { RunId, SessionId, type ChatMessage, type Run } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { fakeCaller } from '../../test/fakes.ts';
import { AGENT, approval, fakeChatApi, fakeSessionEvents, message, run, session, T0 } from '../test/fakes.ts';
import { ThreadStore, type PageLooking } from './thread.ts';

const S1 = SessionId.parse('ses_1');
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) { await Promise.resolve(); } };

/** A page a test hides and shows. */
function page(): PageLooking & { set(visible: boolean): void } {
  let visible = true;
  const listeners = new Set<() => void>();
  return {
    now: () => visible,
    watch: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    set: (next) => { visible = next; for (const listener of [...listeners]) { listener(); } },
  };
}

/** A thread on a fake hub whose runs, messages and waiting cards the test changes, with a clock and a page it controls. */
function setup() {
  const api = fakeChatApi();
  const channel = fakeSessionEvents();
  const looking = page();
  const clock = { now: T0 };
  const hub: { runs: Map<RunId, Run>; messages: ChatMessage[]; status: 'idle' | 'running'; waiting: ReturnType<typeof approval>[] } = { runs: new Map(), messages: [], status: 'running', waiting: [] };
  api.run = fakeCaller<'run'>(({ run: id }) => { const found = hub.runs.get(id); return found === undefined ? Promise.reject(new Error('no run')) : Promise.resolve(found); });
  api.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [...hub.messages].reverse() }));
  api.session = fakeCaller<'session'>(() => Promise.resolve(session({ status: hub.status })));
  api.waiting = fakeCaller<'waiting'>(() => Promise.resolve({ approvals: hub.waiting, handlers: [] }));
  const store = new ThreadStore(S1, {
    api, events: channel.subscribe, clock: () => clock.now, client: () => ({ timeZone: 'UTC', locale: 'en', now: clock.now }), me: () => session().owner, changed: vi.fn(), looking,
    retry: { delays: [0], sleep: () => Promise.resolve() }, frame: (draw) => { draw(); return () => undefined; },
  }, { page: 50, runsOnOpen: 60, typingFor: 1_000, presenceEvery: 3_000, backAfter: 2_000 });
  return { api, store, hub, clock, looking, push: (event: Parameters<typeof channel.push>[1]) => { channel.push(S1, event); }, listening: () => channel.listeners(S1) };
}

/** A turn where the agent's bash call waits for approval. */
function waitingTurn(t: ReturnType<typeof setup>) {
  const bash = run({ id: 'run_bash', fn: 'fs/bash', status: 'awaiting-approval', turn: 'trn_1' });
  const card = approval({ id: 'apr_bash', run: 'run_bash', fn: 'fs/bash' });
  const asked = message({ id: 'msg_ask', turn: 'trn_1', parts: [{ type: 'text', text: 'Check the processes' }], createdAt: T0 });
  const answer = message({ id: 'msg_ans', turn: 'trn_1', author: AGENT, role: 'assistant', status: 'streaming', parts: [{ type: 'text', text: 'Let me look.' }], runs: ['run_bash'], createdAt: T0 + 1 });
  t.hub.runs.set(bash.id, bash);
  t.hub.messages = [asked, answer];
  t.hub.waiting = [card];
  return { bash, card, asked, answer };
}

/** What the hub has once the call was approved (elsewhere) and the agent finished. */
function finished(t: ReturnType<typeof setup>, w: ReturnType<typeof waitingTurn>): void {
  t.hub.runs.set(w.bash.id, { ...w.bash, status: 'done', endedAt: T0 + 5_000, outcome: { status: 'done', result: 'ok' } });
  t.hub.messages = [w.asked, { ...w.answer, status: 'done', parts: [{ type: 'text', text: 'Let me look. All clear.' }] }];
  t.hub.waiting = [];
  t.hub.status = 'idle';
}

describe('opening a chat held from before', () => {
  it('shows what the hub has now: the call approved in the Inbox runs to the end, its card is gone, the reply is there', async () => {
    const t = setup();
    const w = waitingTurn(t);
    await t.store.open();
    await flush();
    expect(t.store.runs.value.get(w.bash.id)?.status).toBe('awaiting-approval');
    expect(t.store.approvals.value.map((a) => a.id)).toEqual(['apr_bash']);
    // the person leaves the chat (its live updates stop), approves in the Inbox, and the agent finishes meanwhile
    t.store.close();
    finished(t, w);
    await t.store.open();
    await flush();
    expect(t.store.runs.value.get(w.bash.id)?.status).toBe('done');
    expect(t.store.approvals.value).toEqual([]);
    expect(t.store.messages.value.at(-1)).toMatchObject({ status: 'done', parts: [{ type: 'text', text: 'Let me look. All clear.' }] });
    expect(t.store.running.value).toBe(false);
    expect(t.store.stale.value).toBe(false);
  });

  it('drops what streamed here for an answer that finished while its events were lost', async () => {
    const t = setup();
    const w = waitingTurn(t);
    await t.store.open();
    await flush();
    // a few words streamed live before the connection went
    t.push({ type: 'token', message: w.answer.id, text: ' Checking' });
    expect(t.store.live.value.has(w.answer.id)).toBe(true);
    t.store.close();
    finished(t, w);
    await t.store.open();
    await flush();
    expect(t.store.live.value.has(w.answer.id)).toBe(false);
    expect(t.store.messages.value.find((m) => m.id === w.answer.id)?.parts).toEqual([{ type: 'text', text: 'Let me look. All clear.' }]);
  });

  it('keeps an answer still streaming here that the hub’s page hasn’t caught up with', async () => {
    const t = setup();
    const w = waitingTurn(t);
    await t.store.open();
    t.push({ type: 'token', message: w.answer.id, text: ' More words that came live.' });
    await t.store.open();
    expect(t.store.messages.value.find((m) => m.id === w.answer.id)?.parts).toEqual([{ type: 'text', text: 'Let me look. More words that came live.' }]);
  });
});

describe('the page coming back into view', () => {
  it('after a while hidden, catches the chat up quietly: no "catching up" flag, the final state shown', async () => {
    const t = setup();
    const w = waitingTurn(t);
    await t.store.open();
    await flush();
    const reads = t.api.session.calls.length;
    // the phone locks for 5 minutes; the browser pauses the live connection, so the hub's events never arrive
    t.looking.set(false);
    finished(t, w);
    t.clock.now += 5 * 60_000;
    t.looking.set(true);
    expect(t.store.stale.value).toBe(false);
    await flush();
    expect(t.api.session.calls.length).toBe(reads + 1);
    expect(t.store.runs.value.get(w.bash.id)?.status).toBe('done');
    expect(t.store.approvals.value).toEqual([]);
    expect(t.store.stale.value).toBe(false);
  });

  it('reads nothing again after a glance away of a second, nor once the chat is closed', async () => {
    const t = setup();
    waitingTurn(t);
    await t.store.open();
    await flush();
    const reads = t.api.session.calls.length;
    t.looking.set(false);
    t.clock.now += 1_000;
    t.looking.set(true);
    await flush();
    expect(t.api.session.calls.length).toBe(reads);
    t.looking.set(false);
    t.store.close();
    t.clock.now += 60_000;
    t.looking.set(true);
    await flush();
    expect(t.api.session.calls.length).toBe(reads);
  });

  it('says it may be behind only once a quiet catch-up failed', async () => {
    const t = setup();
    waitingTurn(t);
    await t.store.open();
    await flush();
    t.api.session = fakeCaller<'session'>(() => Promise.reject(new Error('offline')));
    t.looking.set(false);
    t.clock.now += 10_000;
    t.looking.set(true);
    await flush();
    expect(t.store.stale.value).toBe(true);
    t.store.close();
  });
});

describe('cards and pills never stay "Needs approval" after the hub says otherwise', () => {
  it('reads the run again when its card is decided elsewhere, so the pill moves on even if the run’s own event is lost', async () => {
    const t = setup();
    const w = waitingTurn(t);
    await t.store.open();
    await flush();
    t.hub.runs.set(w.bash.id, { ...w.bash, status: 'running' });
    t.push({ type: 'approval', approval: { ...w.card, status: 'approved' } });
    await flush();
    expect(t.store.approvals.value).toEqual([]);
    expect(t.store.runs.value.get(w.bash.id)?.status).toBe('running');
  });

  it('reads again a run shown waiting when the hub holds no card for it any more', async () => {
    const t = setup();
    const w = waitingTurn(t);
    await t.store.open();
    await flush();
    t.hub.runs.set(w.bash.id, { ...w.bash, status: 'done', endedAt: T0 + 1_000 });
    t.hub.waiting = [];
    await t.store.loadWaiting();
    await flush();
    expect(t.store.runs.value.get(RunId.parse('run_bash'))?.status).toBe('done');
  });
});
