/**
 * The auto mode classifier's question (`auto.ts`): the chat's last messages (a message with no text left out), and for
 * a subagent's call what the chat's agent asked the subagent to do (its own chat's first message, clipped, or its
 * title when it has none), then the action and its args.
 */
import { ActorId, mintId, ModelCallId, noFnStats, QualifiedName, RunId, SessionId, SystemName, type FnRecord, type Session } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { memoryLog, testStore } from '../testing.ts';
import type { HubStore } from '../store/index.ts';
import { LlmAutoClassifier } from './auto.ts';

const ME = ActorId.parse('act_me');
const AGENT = ActorId.parse('act_agent');
const RUN = RunId.parse('run_1');

const session = (id: string, title = ''): Session => ({
  id: SessionId.parse(id), title, owner: ME, agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [],
  createdAt: 0, updatedAt: 0, archived: false, fnMode: 'auto',
});

const trip: FnRecord = {
  name: QualifiedName.parse('books/book_trip'), system: SystemName.parse('books'), version: 'h1', origin: 'contract', available: true, paused: false, disabled: false, stats: noFnStats(), updatedAt: 1,
  decl: {
    name: 'book_trip', description: 'Book a trip.', kind: 'native', args: { name: 'any' }, returns: { name: 'any' }, deps: [], handlers: {}, progress: { type: 'none' },
    operations: { cancel: true, pause: false, undo: false, background: false }, display: 'card', limits: {}, visibility: 'both', tags: [],
  },
};

let at = 1;
async function say(store: HubStore, chat: Session, role: 'user' | 'assistant', text: string | undefined): Promise<void> {
  await store.table('messages').insert({
    id: mintId('message'), session: chat.id, turn: mintId('turn'), author: role === 'user' ? ME : AGENT, role, parts: text === undefined ? [] : [{ type: 'text', text }],
    runs: [], status: 'done', replyAll: false, answerers: [], createdAt: at++,
  });
}

async function classifier() {
  const store = await testStore();
  const sent: string[] = [];
  const answers: string[] = ['{"allow": false, "reason": "Not asked."}'];
  const auto = new LlmAutoClassifier({
    store: () => store, clock: () => 3, log: memoryLog().log, tuning: { FNLOOM_AUTO_CLASSIFIER_WAIT: 5_000 },
    llm: () => ({
      chat: (input) => {
        sent.push(input.request.messages.map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content))).join('\n'));
        const value = answers.shift() ?? '{"allow": true, "reason": "You asked for it."}';
        return Promise.resolve({ value, call: ModelCallId.parse('mdl_1'), cost: 0, model: 'cheap' });
      },
    }),
  });
  await auto.set({ model: { model: { model: 'cheap' } }, messages: 3 }, ME);
  return { store, auto, sent };
}

describe('the auto mode classifier\'s question', () => {
  it('gives the chat\'s last messages, leaving out one with no text', async () => {
    const { store, auto, sent } = await classifier();
    const chat = session('ses_chat');
    await say(store, chat, 'user', 'book me a trip to Oslo');
    await say(store, chat, 'assistant', undefined);
    await say(store, chat, 'assistant', 'Booking it now.');
    expect(await auto.classify({ session: chat, fn: trip, mode: 'write', args: { to: 'Oslo' }, run: RUN })).toEqual({ allow: true, reason: 'You asked for it.' });
    const question = sent.at(-1) ?? '';
    expect(question).toContain('Person: book me a trip to Oslo\nAgent: Booking it now.');
    expect(question).not.toContain('Agent: \n');
    expect(question).not.toContain('subagent');
  });

  it('says what a subagent was asked to do, from its first message or its title', async () => {
    const { store, auto, sent } = await classifier();
    const chat = session('ses_chat');
    await say(store, chat, 'user', 'plan my week');
    const sub = session('ses_sub', 'Plan the trip');
    await say(store, sub, 'user', `Book the cheapest trip to Oslo. ${'x'.repeat(2_000)}`);
    await say(store, sub, 'assistant', 'On it.');
    await auto.classify({ session: sub, chat, fn: trip, mode: 'write', args: {}, run: RUN });
    expect(sent.at(-1)).toMatch(/The action is a subagent's: the chat's agent started it to do this: Book the cheapest trip to Oslo\. x+…/);
    const untitled = session('ses_empty', 'Look around');
    await auto.classify({ session: untitled, chat, fn: trip, mode: 'write', args: {}, run: RUN });
    expect(sent.at(-1)).toContain('started it to do this: Look around');
  });
});
