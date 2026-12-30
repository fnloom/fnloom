/**
 * A compacted chat's exchanges in the index (`message-index.ts`), over an in-memory store with a recording indexer:
 * a pass indexes each exchange once, reads only what is new on the next, indexes an older exchange again when an
 * answer in it changed, drops an exchange that went, follows the bus, and forgets a deleted chat.
 */
import { ActorId, IDS, type ChatMessage } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { ChatMessageIndex, exchangeKey, exchangeMessage } from './message-index.ts';

const ADA = ActorId.parse('act_ada');
const AGENT = ActorId.parse('act_agent');
const CHAT = IDS.session.parse('ses_chat');

/** The index over a chat, with an indexer that keeps what it was given (and fails to remove when told). */
async function rig(compacted = true) {
  const store = await testStore();
  const bus = new RecordingBus();
  const { log, records } = memoryLog();
  const upserts: Array<{ key: string; text: string }> = [];
  const removed: string[] = [];
  const state = { failRemove: false };
  await store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 0, disabled: false });
  await store.table('sessions').insert({
    id: CHAT, title: 'Chat', owner: ADA, agent: 'hub/chat', participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 0, updatedAt: 0, archived: false,
    ...(compacted ? { compacted: { compaction: IDS.compaction.parse('cmp_1'), upTo: 0, text: 'so far' } } : {}),
  });
  const index = new ChatMessageIndex({
    store, bus, log,
    indexer: () => ({
      upsert: (items) => { upserts.push(...items.map((item) => ({ key: item.key, text: item.text }))); return Promise.resolve(); },
      remove: (_kind, keys) => { if (state.failRemove) return Promise.reject(new Error('index down')); removed.push(...keys); return Promise.resolve(); },
    }),
  });
  let n = 0;
  const say = (role: 'user' | 'assistant', text: string, at: number, patch: Partial<ChatMessage> = {}): Promise<ChatMessage> => store.table('messages').insert({
    id: IDS.message.parse(`msg_${String(++n)}`), session: CHAT, turn: IDS.turn.parse('trn_1'), author: role === 'user' ? ADA : AGENT, role, parts: [{ type: 'text', text }], runs: [],
    status: 'done', replyAll: false, answerers: [], createdAt: at, ...patch,
  });
  return { store, bus, records, index, upserts, removed, state, say };
}

describe('exchange keys', () => {
  it('name the chat and the person’s message, and read back only for their own chat', () => {
    const key = exchangeKey(CHAT, IDS.message.parse('msg_9'));
    expect(exchangeMessage(CHAT, key)).toBe('msg_9');
    expect(exchangeMessage(IDS.session.parse('ses_other'), key)).toBeUndefined();
  });
});

describe('a pass over a chat', () => {
  it('indexes each exchange, then only what is new, an older one whose answer changed, and drops one that went', async () => {
    const r = await rig();
    const first = await r.say('user', 'Plan a trip', 10);
    await r.say('assistant', 'Lisbon?', 11);
    await r.say('assistant', 'still writing', 12, { status: 'streaming' });
    const second = await r.say('user', 'Yes', 20);
    expect(await r.index.index(CHAT)).toBe(2);
    expect(r.upserts).toEqual([
      { key: exchangeKey(CHAT, first.id), text: 'Person (Ada): Plan a trip\n\nAgent (someone): Lisbon?' },
      { key: exchangeKey(CHAT, second.id), text: 'Person (Ada): Yes' },
    ]);
    expect((await r.store.table('sessions').get(CHAT))?.messagesIndexed).toEqual({ message: second.id, at: 20 });

    // an answer a late run attached to the first exchange: that exchange is read again on its own
    r.upserts.length = 0;
    const late = await r.say('assistant', 'Booked.', 15);
    expect(await r.index.index(CHAT, { changed: [late] })).toBe(2);
    expect(r.upserts.map((u) => u.key)).toEqual([exchangeKey(CHAT, second.id), exchangeKey(CHAT, first.id)]);
    expect(r.upserts[1]?.text).toContain('Agent (someone): Booked.');

    // the newest exchange went (an undone turn): its item goes and the mark falls back to the one before
    await r.store.table('messages').remove(second.id);
    r.upserts.length = 0;
    await r.index.index(CHAT);
    expect(r.removed).toEqual([exchangeKey(CHAT, second.id)]);
    expect((await r.store.table('sessions').get(CHAT))?.messagesIndexed).toEqual({ message: first.id, at: 10 });
  });

  it('drops an exchange with no words left, and skips a chat that is not compacted when asked to', async () => {
    const r = await rig(false);
    const blank = await r.say('user', '', 10);
    expect(await r.index.index(CHAT, { ifCompacted: true })).toBe(0);
    expect(await r.index.index(CHAT)).toBe(0);
    expect(r.removed).toEqual([exchangeKey(CHAT, blank.id)]);
    expect(await r.index.index(IDS.session.parse('ses_none'))).toBe(0);
  });
});

describe('following the bus', () => {
  it('indexes a compacted chat when an answer settles (once more if one comes mid-pass), and forgets a deleted chat', async () => {
    const r = await rig();
    const stop = r.index.start();
    await r.say('user', 'Hello', 10);
    const answer = await r.say('assistant', 'Hi', 11);
    r.bus.publish('message', { message: answer });
    r.bus.publish('message', { message: answer });
    r.bus.publish('message', { message: { ...answer, role: 'user' } });
    await r.index.idle();
    await r.index.idle();
    expect(r.upserts.length).toBeGreaterThanOrEqual(1);
    expect(r.upserts.every((u) => u.key === exchangeKey(CHAT, IDS.message.parse('msg_1')))).toBe(true);

    r.state.failRemove = true;
    r.bus.publish('session.deleted', { session: CHAT, participants: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.records.some((rec) => rec.msg === 'chat.messages.index-failed')).toBe(true);
    stop();
  });

  it('indexes every imported chat, also one that comes just as the pass before it ends', async () => {
    // a chat imported a few microtasks after the last pass's chat is read lands somewhere between the loop ending and
    // the pass clearing; each delay is tried so the gap between the two is hit
    for (let ticks = 0; ticks < 12; ticks++) {
      const r = await rig();
      const stop = r.index.start();
      const seen: string[] = [];
      const second = IDS.session.parse(`ses_late${String(ticks)}`);
      r.index.index = (id) => {
        seen.push(id);
        if (id === CHAT) {
          void (async () => {
            for (let i = 0; i < ticks; i++) await Promise.resolve();
            r.bus.publish('session.imported', { session: second, owner: ADA });
          })();
        }
        return Promise.resolve(0);
      };
      r.bus.publish('session.imported', { session: CHAT, owner: ADA });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await r.index.idle();
      expect(seen, `after ${String(ticks)} ticks`).toEqual([CHAT, second]);
      stop();
    }
  });
});
