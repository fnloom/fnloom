import { IDS, QualifiedName, CHAT_SUGGESTIONS_OPTION, CHAT_SUGGESTIONS_PURPOSE, type ChatSuggestionsSetting, type ResolvedRole, type TurnId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { conversationTail, readChatSuggestions, setChatSuggestions, suggestionsPrompt, tidySuggestions } from './chat-suggestions.ts';
import { createChat } from './chat.ts';
import { agentActorId } from './support.ts';
import { actorId, chatRig, CLIENT, settle } from './testing.ts';

const chatAgent = agentActorId('hub/chat');
const MODEL: ResolvedRole = { model: 'small-chat', provider: 'openrouter' };

/** A chat world with chat suggestions wired: the role resolves to `model` (none: unset), and the setting as given. */
async function world(options: { setting?: Partial<ChatSuggestionsSetting>; model?: ResolvedRole | undefined } = {}) {
  const rig = await chatRig();
  await rig.init();
  const model = 'model' in options ? options.model : MODEL;
  const asked: string[] = [];
  const chat = createChat({ ...rig.deps, roles: { resolve: (role) => { asked.push(role); return Promise.resolve(model); } } });
  const session = await chat.sessions.create({ owner: rig.admin.id });
  await setChatSuggestions(rig.store, { enabled: true, count: 3, chars: 4096, ...options.setting }, rig.admin.id, 1);
  /** One turn: the person's message, and the agent's answer (unless `answer` is false). */
  async function turn(text: string, answer: string | false = 'Sure.'): Promise<TurnId> {
    const sent = await chat.turns.send({ session: session.id, author: rig.admin.id, client: CLIENT, parts: [{ type: 'text', text }] });
    if (answer !== false) {
      const message = await chat.turns.begin({ turn: sent.turn, author: chatAgent });
      await chat.turns.finish(message.id, [{ type: 'text', text: answer }, { type: 'call', run: IDS.run.parse('run_x1'), fn: QualifiedName.parse('crm/find_secret') }], 'done');
    }
    return sent.turn;
  }
  return { ...rig, chat, session, asked, turn };
}

/** The suggestions answer the fixture model gives. */
const answer = (...suggestions: string[]): string => JSON.stringify({ suggestions });

describe('chat suggestions', () => {
  it('are offered after an agent turn ends: kept on the chat, sent live, counted as the person\'s spend under the role', async () => {
    const w = await world();
    w.llm.answers.push(answer('Show me the totals', 'Make it shorter', 'Thanks!'));
    const turn = await w.turn('Summarize the report', 'Here is the summary.');
    await w.chat.turns.settle(turn, 'done');
    await settle();
    expect(w.asked).toEqual(['chat_suggest']);
    const call = w.llm.asked[0];
    expect(call).toMatchObject({ model: { model: 'small-chat' }, provider: 'openrouter', request: { responseFormat: { strict: true } } });
    const text = JSON.stringify(call?.request.messages);
    expect(text).toContain('Person: Summarize the report');
    expect(text).toContain('Assistant: Here is the summary.');
    // fn calls and their payloads never reach it
    expect(text).not.toContain('find_secret');
    expect(w.bus.of('chat.suggestions')).toEqual([{ session: w.session.id, texts: ['Show me the totals', 'Make it shorter', 'Thanks!'], turn }]);
    expect((await w.store.table('sessions').get(w.session.id))?.chatSuggestions).toMatchObject({ texts: ['Show me the totals', 'Make it shorter', 'Thanks!'], turn });
    // the person's spend, under the Chat suggestions line
    expect(w.llm.sites[0]).toEqual({ purpose: CHAT_SUGGESTIONS_PURPOSE, actor: w.admin.id, session: w.session.id });
  });

  it('may come back as one, or none, and never more than the count', async () => {
    const one = await world({ setting: { count: 2 } });
    one.llm.answers.push(answer('Yes, go ahead', 'No', 'Maybe later'));
    const first = await one.turn('Should I send it?', 'Want me to send it?');
    await one.chat.turns.settle(first, 'done');
    await settle();
    expect(one.bus.of('chat.suggestions')[0]?.texts).toEqual(['Yes, go ahead', 'No']);

    const none = await world();
    none.llm.answers.push(answer());
    const second = await none.turn('Thanks', 'You are welcome.');
    await none.chat.turns.settle(second, 'done');
    await settle();
    expect(none.llm.asked).toHaveLength(1);
    expect(none.bus.of('chat.suggestions')).toEqual([]);
    expect((await none.store.table('sessions').get(none.session.id))?.chatSuggestions).toBeUndefined();

    const single = await world();
    single.llm.answers.push(answer('  "Do it"  '));
    const third = await single.turn('Plan it', 'Shall I start?');
    await single.chat.turns.settle(third, 'done');
    await settle();
    expect(single.bus.of('chat.suggestions')[0]?.texts).toEqual(['Do it']);
  });

  it('are skipped when off, with a count of 0, without a model, after a failed or stopped turn, a turn no agent answered, or in a shared chat', async () => {
    const off = await world({ setting: { enabled: false } });
    await off.chat.turns.settle(await off.turn('a'), 'done');
    const zero = await world({ setting: { count: 0 } });
    await zero.chat.turns.settle(await zero.turn('a'), 'done');
    const noModel = await world({ model: undefined });
    await noModel.chat.turns.settle(await noModel.turn('a'), 'done');
    const failed = await world();
    await failed.chat.turns.settle(await failed.turn('a'), 'failed');
    const stopped = await world();
    await stopped.chat.turns.settle(await stopped.turn('a'), 'cancelled');
    const unanswered = await world();
    await unanswered.chat.turns.settle(await unanswered.turn('a', false), 'done');
    const shared = await world();
    const row = await shared.store.table('sessions').get(shared.session.id);
    if (row === undefined) { throw new Error('no session'); }
    await shared.store.table('sessions').put({ ...row, participants: [...row.participants, { actor: actorId('act_bob'), role: 'member', notify: 'all', joinedAt: 0 }] });
    await shared.chat.turns.settle(await shared.turn('a'), 'done');
    await settle();
    for (const w of [off, zero, noModel, failed, stopped, unanswered, shared]) {
      expect(w.llm.asked).toEqual([]);
      expect(w.bus.of('chat.suggestions')).toEqual([]);
    }
    expect(noModel.asked).toEqual(['chat_suggest']);
  });

  it('offer nothing when the model fails or answers nonsense, and the turn is unharmed', async () => {
    const w = await world();
    w.llm.answers.push(new Error('provider down'), 'not json');
    const first = await w.turn('a');
    await w.chat.turns.settle(first, 'done');
    await settle();
    const second = await w.turn('b');
    await w.chat.turns.settle(second, 'done');
    await settle();
    expect(w.llm.asked).toHaveLength(2);
    expect(w.bus.of('chat.suggestions')).toEqual([]);
    expect((await w.store.table('turns').get(first))?.status).toBe('done');
    expect(w.logs.map((l) => l.msg)).toEqual(expect.arrayContaining(['chat.suggestions.failed', 'chat.suggestions.unreadable']));
  });

  it('are cleared by the next message, and dropped when one was sent while they were made', async () => {
    const w = await world();
    w.llm.answers.push(answer('One', 'Two'));
    const turn = await w.turn('a');
    await w.chat.turns.settle(turn, 'done');
    await settle();
    expect((await w.store.table('sessions').get(w.session.id))?.chatSuggestions?.texts).toEqual(['One', 'Two']);
    const before = (await w.store.table('sessions').get(w.session.id))?.updatedAt;
    await w.chat.turns.send({ session: w.session.id, author: w.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'Something else' }] });
    expect((await w.store.table('sessions').get(w.session.id))?.chatSuggestions).toBeUndefined();
    expect(w.bus.of('chat.suggestions').at(-1)).toEqual({ session: w.session.id, texts: [] });
    expect(before).toBeDefined();

    // a message sent while the model was answering: what it suggests no longer follows, so it is not kept
    const late = await world();
    let release: (value: string) => void = () => undefined;
    late.llm.chat = (input) => { late.llm.asked.push(input); return new Promise((resolve) => { release = (value) => { resolve({ value, call: IDS.modelCall.parse('mdl_1'), cost: 0, model: 'fixture' }); }; }); };
    const lateTurn = await late.turn('a');
    await late.chat.turns.settle(lateTurn, 'done');
    await settle();
    await late.chat.turns.send({ session: late.session.id, author: late.admin.id, client: CLIENT, parts: [{ type: 'text', text: 'never mind' }] });
    release(answer('One'));
    await settle();
    expect(late.bus.of('chat.suggestions')).toEqual([]);
    expect((await late.store.table('sessions').get(late.session.id))?.chatSuggestions).toBeUndefined();
  });

  it('keep the setting as the admin saved it, off by default', async () => {
    const rig = await chatRig();
    expect(await readChatSuggestions(rig.store)).toEqual({ value: { enabled: false, count: 3, chars: 4096 } });
    expect(await setChatSuggestions(rig.store, { enabled: true, count: 1, chars: 1000 }, rig.admin.id, 5)).toEqual({ value: { enabled: true, count: 1, chars: 1000 }, setBy: rig.admin.id, updatedAt: 5 });
    expect((await rig.store.table('hubOptions').get(CHAT_SUGGESTIONS_OPTION))?.key).toBe(CHAT_SUGGESTIONS_OPTION);
  });
});

describe('the conversation the model reads', () => {
  const text = (role: 'user' | 'assistant', words: string) => ({ role, parts: [{ type: 'text' as const, text: words }] });

  it('is the last N characters of the person\'s and the assistant\'s words, oldest first', () => {
    const messages = [text('user', 'first question'), text('assistant', 'first answer'), text('user', 'second question'), text('assistant', 'x'.repeat(50))];
    const whole = conversationTail(messages, 10_000);
    expect(whole).toBe(`Person: first question\n\nAssistant: first answer\n\nPerson: second question\n\nAssistant: ${'x'.repeat(50)}`);
    const cut = conversationTail(messages, 80);
    expect(cut).toHaveLength(80);
    expect(cut.startsWith('…')).toBe(true);
    expect(cut.endsWith('x'.repeat(50))).toBe(true);
    expect(whole.endsWith(cut.slice(1))).toBe(true);
  });

  it('leaves out messages with no words, and everything but text and mentions', () => {
    const messages = [
      { role: 'user' as const, parts: [{ type: 'text' as const, text: 'ask ' }, { type: 'mention' as const, provider: QualifiedName.parse('hub/resources'), label: 'report.pdf', target: null, text: 'the report' }] },
      { role: 'assistant' as const, parts: [{ type: 'reasoning' as const, text: 'thinking hard' }] },
    ];
    expect(conversationTail(messages, 1000)).toBe('Person: ask @report.pdf');
  });

  it('explains the task in general terms: the person\'s voice, short, their language, up to the count', () => {
    const [system, user] = suggestionsPrompt('Person: hi', 4);
    expect(system?.content).toContain('up to 4');
    expect(system?.content).toMatch(/person's voice/);
    expect(system?.content).toMatch(/language the person writes in/);
    expect(system?.content).toMatch(/short/i);
    expect(user?.content).toContain('Person: hi');
  });

  it('tidies the answer: trimmed, no blanks, repeats or overlong ones, at most the count', () => {
    expect(tidySuggestions(['  a  b ', '', 'A B', 'c'.repeat(300), 'd', 'e'], 2)).toEqual(['a b', 'd']);
  });
});
