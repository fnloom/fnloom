/**
 * Streamed words drawn once a frame: a fast stream makes one new list of messages per frame however many tokens came,
 * anything else the channel says draws the words before it first (so the order holds), and an answer's live segments
 * are read through a cell of its own, so words streaming into one answer don't redraw another.
 */
import { MessageId, SessionId } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { effect, stop } from 'vue';
import { fakeChatApi, fakeSessionEvents, message, session, T0 } from '../test/fakes.ts';
import { ThreadStore, type FrameScheduler } from './thread.ts';

const S1 = SessionId.parse('ses_1');

/** Frames the test draws by hand. */
function frames() {
  const due: (() => void)[] = [];
  const schedule: FrameScheduler = (draw) => {
    due.push(draw);
    return () => { const at = due.indexOf(draw); if (at >= 0) { due.splice(at, 1); } };
  };
  return { schedule, pending: () => due.length, draw: () => { for (const draw of due.splice(0)) { draw(); } } };
}

function thread() {
  const channel = fakeSessionEvents();
  const frame = frames();
  const store = new ThreadStore(S1, {
    api: fakeChatApi(), events: channel.subscribe, clock: () => T0, client: () => ({ timeZone: 'UTC', locale: 'en', now: T0 }),
    me: () => session().owner, changed: vi.fn(), frame: frame.schedule,
  }, { page: 50, runsOnOpen: 10, typingFor: 1_000, presenceEvery: 3_000 });
  return { store, frame, push: (event: Parameters<typeof channel.push>[1]) => { channel.push(S1, event); } };
}

const answer = (id: string, text = '') => message({ id, role: 'assistant', author: 'act_agent', status: 'streaming', parts: text === '' ? [] : [{ type: 'text', text }] });

describe('streamed words', () => {
  it('draws every token of a frame with one new list of messages', async () => {
    const t = thread();
    await t.store.open();
    const id = MessageId.parse('msg_a');
    t.push({ type: 'message', message: answer('msg_a') });
    const before = t.store.messages.value;
    for (const word of ['One ', 'two ', 'three ', 'four.']) { t.push({ type: 'token', message: id, text: word }); }
    // nothing drawn until the frame, and only one frame asked for
    expect(t.store.messages.value).toBe(before);
    expect(t.frame.pending()).toBe(1);
    const seen: unknown[] = [];
    const watcher = effect(() => { seen.push(t.store.messages.value); });
    seen.length = 0;
    t.frame.draw();
    expect(seen).toHaveLength(1);
    expect(t.store.messages.value.at(-1)?.parts).toEqual([{ type: 'text', text: 'One two three four.' }]);
    expect(t.store.liveOf({ id })).toEqual([{ kind: 'text', text: 'One two three four.' }]);
    stop(watcher);
  });

  it('keeps reasoning and words in the order they came within a frame', async () => {
    const t = thread();
    await t.store.open();
    const id = MessageId.parse('msg_a');
    t.push({ type: 'message', message: answer('msg_a') });
    t.push({ type: 'reasoning', message: id, text: 'Look ' });
    t.push({ type: 'reasoning', message: id, text: 'first.' });
    t.push({ type: 'token', message: id, text: 'Found ' });
    t.push({ type: 'reasoning', message: id, text: 'Check.' });
    t.push({ type: 'token', message: id, text: 'it.' });
    t.frame.draw();
    expect(t.store.liveOf({ id })).toEqual([
      { kind: 'reasoning', text: 'Look first.' }, { kind: 'text', text: 'Found ' }, { kind: 'reasoning', text: 'Check.' }, { kind: 'text', text: 'it.' },
    ]);
    expect(t.store.messages.value.at(-1)?.parts).toEqual([{ type: 'text', text: 'Found it.' }]);
  });

  it('draws the words before any other event first, and calls off the frame', async () => {
    const t = thread();
    await t.store.open();
    const id = MessageId.parse('msg_a');
    t.push({ type: 'message', message: answer('msg_a') });
    t.push({ type: 'token', message: id, text: 'Let me look. ' });
    // the answer's next copy names a run: the words before it are drawn before the run is placed after them
    t.push({ type: 'message', message: { ...answer('msg_a', 'Let me look. '), runs: [] } });
    expect(t.frame.pending()).toBe(0);
    expect(t.store.messages.value.at(-1)?.parts).toEqual([{ type: 'text', text: 'Let me look. ' }]);
    t.push({ type: 'token', message: id, text: 'Done.' });
    t.push({ type: 'message', message: { ...answer('msg_a', 'Let me look. Done.'), status: 'done' } });
    expect(t.store.messages.value.at(-1)?.status).toBe('done');
    expect(t.store.liveOf({ id })?.map((s) => s.kind)).toEqual(['text']);
  });

  it('keeps words for an answer that is not here yet until its message comes', async () => {
    const t = thread();
    await t.store.open();
    const id = MessageId.parse('msg_late');
    t.push({ type: 'token', message: id, text: 'Hel' });
    t.frame.draw();
    t.push({ type: 'message', message: answer('msg_late') });
    expect(t.store.messages.value.at(-1)?.parts).toEqual([{ type: 'text', text: 'Hel' }]);
  });

  it('draws what is held when the thread closes', async () => {
    const t = thread();
    await t.store.open();
    const id = MessageId.parse('msg_a');
    t.push({ type: 'message', message: answer('msg_a') });
    t.push({ type: 'token', message: id, text: 'Bye' });
    t.store.close();
    expect(t.frame.pending()).toBe(0);
    expect(t.store.messages.value.at(-1)?.parts).toEqual([{ type: 'text', text: 'Bye' }]);
  });

  it("redraws only the answer the words stream into (each answer's live segments are a cell of its own)", async () => {
    const t = thread();
    await t.store.open();
    const a = MessageId.parse('msg_a');
    const b = MessageId.parse('msg_b');
    t.push({ type: 'message', message: answer('msg_a') });
    t.push({ type: 'token', message: a, text: 'Earlier answer.' });
    t.push({ type: 'message', message: { ...answer('msg_a', 'Earlier answer.'), status: 'done' } });
    t.push({ type: 'message', message: answer('msg_b') });
    let readsOfA = 0;
    let readsOfB = 0;
    const watchA = effect(() => { void t.store.liveOf({ id: a }); readsOfA++; });
    const watchB = effect(() => { void t.store.liveOf({ id: b }); readsOfB++; });
    readsOfA = 0;
    readsOfB = 0;
    for (const word of ['New ', 'words ', 'here.']) {
      t.push({ type: 'token', message: b, text: word });
      t.frame.draw();
    }
    expect(readsOfA).toBe(0);
    expect(readsOfB).toBe(3);
    expect(t.store.liveOf({ id: b })).toEqual([{ kind: 'text', text: 'New words here.' }]);
    stop(watchA);
    stop(watchB);
  });
});
