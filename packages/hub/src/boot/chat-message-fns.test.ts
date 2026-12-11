/**
 * Chats messaging chats (`hub/chats_list`, `hub/chat_send`, `chat/chat-messages.ts`), on a hub with every real module
 * (an in-memory database) and a scripted model: the list pages the chats a person can see with their status (waiting
 * on the person, a stopped subagent), never another person's private chat; a message goes into an idle chat as a new
 * turn, joins a working chat's turn (read at its next step), carries a stopped subagent on; the receiving model reads
 * it in `<received_message>`; a Read-only chat can't send; sending always asks with each chat on the card (in Auto and
 * Full access too), and only the ticked chats get it, unless the person said "Always" for it (an admin's deny still
 * wins); archived chats are listed, marked and filtered; `updated` is the last activity from now, in words.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Chunk } from '@aeye/core';
import {
  ActorId, agoWords, type Approval, CHAT_SEND_FN, CHATS_LIST_FN, type ChatSendTarget, type ChatSent, ChatMessage, limitHit, Run as RunRecord, MessageId, RunId, type FnRecord, type Session, ChatsListPage, ChatSendResult, mintId, PolicyId, QualifiedName, RECEIVED_MESSAGE_NOTE, receivedMessageXml, SubagentResult, SUBAGENT_KEY, type Run, SessionId, TurnId,
} from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, calls, says } from '../execution/testing.ts';
import { chainLength, checkTarget, listChats, NOT_A_CHAT, sendNote, sendTargets, sendToChat, sendToChats, sentNote } from '../chat/chat-messages.ts';
import type { Chunk as HeldChunk } from '@aeye/core';
import { SessionModeGate } from '../fns/gate.ts';
import { fallback } from '../execution/policies.ts';
import { AGENT_KIND } from '../execution/index.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-chatmsg-'));
let running: RunningHub;
const provider = new ScriptedProvider();
const ADA = ActorId.parse(mintId('actor'));
const BO = ActorId.parse(mintId('actor'));
const CLIENT = { timeZone: 'UTC', locale: 'en', now: 0 };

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
  const { store } = running.services;
  await store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  await store.table('actors').insert({ id: BO, kind: 'user', name: 'Bo', about: '', email: 'bo@example.com', role: 'member', createdAt: 1, disabled: false });
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function until(what: string, done: () => Promise<boolean>, tries = 1_000): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A new chat of a person's, titled. */
async function newChat(title: string, owner: ActorId = ADA): Promise<SessionId> {
  return (await running.services.chat.sessions.create({ owner, title })).id;
}

/** Send a message in a chat; resolves once its turn has settled. */
async function say(session: SessionId, text: string, author: ActorId = ADA): Promise<TurnId> {
  const { chat, store } = running.services;
  const sent = await chat.turns.send({ session, author, parts: [{ type: 'text', text }], client: CLIENT });
  await until('the turn to settle', async () => (await store.table('turns').get(sent.turn))?.status !== 'running');
  return sent.turn;
}

/** The runs of a fn in a turn, oldest first. */
async function runsOf(turn: TurnId, fn: QualifiedName): Promise<Run[]> {
  return (await running.services.store.table('runs').find({ where: { turn, fn }, order: [['createdAt', 'asc']], limit: 10 })).items;
}

/** Wait until a turn has settled. */
async function settled(turn: TurnId): Promise<void> {
  await until('the turn to settle', async () => (await running.services.store.table('turns').get(turn))?.status !== 'running');
}

/** Send a message whose agent calls hub/chat_send; resolves with its turn once the card for it waits on the person. */
async function askedToSend(session: SessionId, text: string): Promise<{ turn: TurnId; approval: Approval }> {
  const { chat, store } = running.services;
  const sent = await chat.turns.send({ session, author: ADA, parts: [{ type: 'text', text }], client: CLIENT });
  let approval: Approval | undefined;
  await until('the chat_send card', async () => {
    const run = (await runsOf(sent.turn, CHAT_SEND_FN))[0];
    approval = run === undefined ? undefined : (await store.table('approvals').find({ where: { run: run.id, status: 'pending' }, limit: 1 })).items[0];
    return approval !== undefined;
  });
  if (approval === undefined) throw new Error('no card');
  return { turn: sent.turn, approval };
}

/** A chat's session record. */
async function sessionOf(id: SessionId): Promise<Session> {
  const session = await running.services.store.table('sessions').get(id);
  if (session === undefined) throw new Error(`no session ${id}`);
  return session;
}

/** A done run's result. */
function resultOf(run: Run | undefined): unknown {
  return run?.outcome?.status === 'done' ? run.outcome.result : undefined;
}

/** Whether any model request so far holds the text. */
function asked(text: string, from = 0): boolean {
  return provider.requests.slice(from).some((request) => JSON.stringify(request.messages).includes(text));
}

/** The XML a received message reads as, JSON-escaped as it sits in a request. */
function inRequest(xml: string): string {
  return JSON.stringify(xml).slice(1, -1);
}

describe('hub/chats_list', () => {
  it('pages the chats a person can see with their status: waiting on them, a stopped subagent, idle; never another person\'s private chat', async () => {
    const { store, chat } = running.services;
    // an idle chat, a subagent that stopped at its step limit, a chat waiting on an approval
    provider.script(says('Hello.'));
    const idle = await newChat('Holiday plans');
    await say(idle, 'Hi.');
    provider.script(calls([['hub__subagent', { command: 'Check run run_q.', limits: { maxSteps: 1 } }]]), calls([['hub__run_status', { run: 'run_q' }]]), says('The helper stopped early.'));
    const parent = await newChat('Run checks');
    const parentTurn = await say(parent, 'Check run_q with a helper.');
    const call = (await runsOf(parentTurn, QualifiedName.parse('hub/subagent')))[0];
    const sub = SubagentResult.parse(resultOf(call));
    expect(sub.status).toBe('stopped');
    const policy = PolicyId.parse(mintId('policy'));
    await store.table('policies').insert({
      id: policy, description: 'ask before run_status', subject: { everyone: true }, target: { fn: QualifiedName.parse('hub/run_status') },
      decision: { effect: 'ask', approver: { by: 'turn-user' } }, priority: 5, createdBy: ADA, createdAt: 1,
    });
    try {
      // its answer is scripted once it is approved, so no other chat takes it meanwhile
      provider.script(calls([['hub__run_status', { run: 'run_w' }]]));
      const waiting = await newChat('Waiting one');
      const sent = await chat.turns.send({ session: waiting, author: ADA, parts: [{ type: 'text', text: 'Check run_w.' }], client: CLIENT });
      await until('the approval', async () => (await store.table('approvals').find({ where: { status: 'pending', fn: QualifiedName.parse('hub/run_status') }, limit: 1 })).items.length > 0);
      // Bo's own chat, and one Bo shares with Ada to read
      const bos = await newChat('Bo private', BO);
      const sharedChat = await newChat('Bo shared', BO);
      await chat.sessions.share(sharedChat, ADA, 'view', BO);

      const now = Date.now();
      const all = await listChats(store, { viewer: ADA, self: idle, now }, { limit: 50 });
      const keys = all.chats.map((one) => one.key);
      expect(keys).not.toContain(bos);
      expect(keys).not.toContain(idle);
      // newest activity first
      const times = all.chats.map((one) => one.updatedAt);
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      const byKey = new Map(all.chats.map((one) => [one.key, one]));
      expect(byKey.get(waiting)).toMatchObject({ name: 'Waiting one', kind: 'chat', status: 'waiting', waiting: { on: 'approval', fn: 'hub/run_status' }, canSend: true });
      expect(byKey.get(waiting)?.waiting?.for).toMatch(/ms|s|min/);
      expect(byKey.get(sub.session)).toMatchObject({ kind: 'subagent', status: 'stopped', stopped: { why: 'limit' }, parent: { key: parent, name: 'Run checks' }, canSend: true });
      expect(byKey.get(sub.session)?.stopped?.reason).toMatch(/step/);
      expect(byKey.get(parent)).toMatchObject({ kind: 'chat', status: 'idle' });
      expect(byKey.get(sharedChat)).toMatchObject({ name: 'Bo shared', owner: 'Bo', canSend: false });
      // the chat it is called from only when asked
      expect((await listChats(store, { viewer: ADA, self: idle, now }, { includeSelf: true, limit: 50 })).chats.find((one) => one.key === idle)).toMatchObject({ self: true, canSend: false });
      // Bo sees his own, not Ada's
      const bo = (await listChats(store, { viewer: BO, now }, {})).chats.map((one) => one.key);
      expect(bo).toContain(bos);
      expect(bo).not.toContain(waiting);

      // paged: two at a time, the next page from `next`
      const first = await listChats(store, { viewer: ADA, self: idle, now }, { limit: 2 });
      expect(first.chats).toHaveLength(2);
      expect(first.next).toBe(2);
      const second = await listChats(store, { viewer: ADA, self: idle, now }, { limit: 2, offset: 2 });
      expect(second.chats.map((one) => one.key)).toEqual(keys.slice(2, 4));
      // filtered by status, kind and name words
      expect((await listChats(store, { viewer: ADA, now }, { status: ['waiting'] })).chats.map((one) => one.key)).toEqual([waiting]);
      expect((await listChats(store, { viewer: ADA, now }, { kind: 'subagent' })).chats.map((one) => one.key)).toContain(sub.session);
      expect((await listChats(store, { viewer: ADA, now }, { kind: 'subagent' })).chats.every((one) => one.kind === 'subagent')).toBe(true);
      expect((await listChats(store, { viewer: ADA, now }, { text: 'holiday' })).chats.map((one) => one.key)).toEqual([idle]);

      // the agent's own call, through the fn: no approval asked, its result the page
      provider.script(calls([['hub__chats_list', { status: ['waiting'] }]]), says('One chat waits on you.'));
      const asking = await newChat('Asker');
      const turn = await say(asking, 'Which of my chats wait on me?');
      const listed = ChatsListPage.parse(resultOf((await runsOf(turn, QualifiedName.parse('hub/chats_list')))[0]));
      expect(listed.chats.map((one) => one.key)).toEqual([waiting]);
      const approval = (await store.table('approvals').find({ where: { status: 'pending' }, limit: 1 })).items[0];
      if (approval === undefined) throw new Error('the approval went away');
      provider.script(says('run_w does not exist.'));
      await running.services.execution.policies.answer(approval.id, { by: ADA, approve: true, remember: 'once' });
      await until('the waiting turn to settle', async () => (await store.table('turns').get(sent.turn))?.status !== 'running');
    } finally {
      await store.table('policies').remove(policy);
    }
  });

  it('names the chat it is called from apart as `here`, so the other chat active just now is never taken for it (regression: "there is no other chat")', async () => {
    const { store } = running.services;
    const person = ActorId.parse(mintId('actor'));
    await store.table('actors').insert({ id: person, kind: 'user', name: 'Dev', about: '', email: 'dev@example.com', role: 'admin', createdAt: 1, disabled: false });
    // a chat answered a minute ago, one with a person's message and no run yet, and the chat that asks
    provider.script(says('Yes, here.'));
    const other = await newChat('You there?', person);
    await say(other, 'You there?', person);
    const unanswered = await newChat('Not answered yet', person);
    await running.services.store.table('messages').insert(ChatMessage.parse({
      id: MessageId.parse(mintId('message')), session: unanswered, role: 'user', author: person, parts: [{ type: 'text', text: 'Hello?' }], status: 'done', createdAt: Date.now(),
      turn: TurnId.parse(mintId('turn')), runs: [], replyAll: false, answerers: [],
    }));
    const asking = await newChat('Hey how\'s it going', person);
    provider.script(calls([['hub__chats_list', {}]]), says('You have two other chats.'));
    const turn = await say(asking, 'Message my other chats.', person);
    const listed = ChatsListPage.parse(resultOf((await runsOf(turn, CHATS_LIST_FN))[0]));
    expect(listed.here).toEqual({ key: asking, name: 'Hey how\'s it going' });
    expect(listed.chats.map((one) => one.key).sort()).toEqual([other, unanswered].sort());
    expect(listed.chats.find((one) => one.key === other)).toMatchObject({ name: 'You there?', kind: 'chat', canSend: true });
    expect(listed.chats.some((one) => one.self === true)).toBe(false);
    // asked to include itself, it is in the list (marked) and not named apart
    const withSelf = await listChats(store, { viewer: person, self: asking, now: Date.now() }, { includeSelf: true });
    expect(withSelf.here).toBeUndefined();
    expect(withSelf.chats.find((one) => one.key === asking)).toMatchObject({ self: true });
  });
});

describe('hub/chat_send', () => {
  it('starts a new turn in an idle chat once the person approves the card, and its model reads it in <received_message>', async () => {
    const { store, execution } = running.services;
    provider.script(says('Noted.'));
    const target = await newChat('Launch checklist');
    const before = await say(target, 'Keep the launch checklist.');
    const from = provider.requests.length;
    const sender = await newChat('Planning');
    // the sending agent finds the key as a model would, from the list
    const send = async (): Promise<Chunk[]> => calls([['hub__chat_send', { to: [target], text: 'The launch moved to 12 March.' }]]);
    provider.script(send, says('Done.'), says('Done.'));
    const { turn, approval } = await askedToSend(sender, 'Tell my checklist chat the launch moved.');
    expect(approval.preview?.parts.find((part) => part.type === 'chats')).toMatchObject({ chats: [{ key: target, name: 'Launch checklist', kind: 'chat', status: 'idle', delivery: 'started' }] });
    await execution.policies.answer(approval.id, { by: ADA, approve: true, remember: 'once', answer: [target] });
    await settled(turn);
    const run = (await runsOf(turn, CHAT_SEND_FN))[0];
    expect(run?.status).toBe('done');
    const result = ChatSendResult.parse(resultOf(run));
    expect(result.chats).toMatchObject([{ key: target, name: 'Launch checklist', outcome: 'sent', delivered: 'started' }]);
    // it answers in its own chat: a reply comes only if its agent sends one
    expect(result.chats[0]?.note).toBe('Its agent starts a new (paid) turn with your message now. It answers in its own chat: you hear back only if it replies to you (a message received here).');
    expect(result.note).toBe('Sent to 1 chat. It answers in its own chat: you hear back only if it replies to you (a message received here). Don\'t send it again.');
    const sent = result.chats[0];
    // a new turn in the target chat, its message marked as received from the sending chat
    await until('the new turn', async () => (await store.table('turns').find({ where: { session: target }, limit: 5 })).items.length === 2);
    const message = await store.table('messages').get(sent?.message ?? 'none');
    expect(message).toMatchObject({ session: target, role: 'user', received: { key: sender, name: 'Planning', kind: 'chat', run: run?.id } });
    expect(message?.turn).not.toBe(before);
    await until('the target turn to settle', async () => (await store.table('turns').get(message?.turn ?? 'none'))?.status === 'done');
    // what its model read: the message in <received_message>, never as the person's words
    if (message?.received === undefined) throw new Error('not received');
    const xml = receivedMessageXml(message.received, 'The launch moved to 12 March.');
    expect(xml).toBe(`<received_message from_key="${sender}" from="Planning" from_kind="chat" sent="${new Date(message.received.sentAt).toISOString()}" note="${RECEIVED_MESSAGE_NOTE}">\nThe launch moved to 12 March.\n</received_message>`);
    // fn names in what the model reads are written as its tools spell them
    expect(asked(inRequest(xml.replace('hub/chat_send', 'hub__chat_send')), from)).toBe(true);
  });

  it('joins a working chat\'s turn: no new turn, read at its next step', async () => {
    const { store, chat, execution } = running.services;
    const policy = PolicyId.parse(mintId('policy'));
    await store.table('policies').insert({
      id: policy, description: 'ask before run_status', subject: { everyone: true }, target: { fn: QualifiedName.parse('hub/run_status') },
      decision: { effect: 'ask', approver: { by: 'turn-user' } }, priority: 5, createdBy: ADA, createdAt: 1,
    });
    try {
      provider.script(calls([['hub__run_status', { run: 'run_j' }]]));
      const target = await newChat('Busy one');
      const sent = await chat.turns.send({ session: target, author: ADA, parts: [{ type: 'text', text: 'Check run_j.' }], client: CLIENT });
      await until('the approval', async () => (await store.table('approvals').find({ where: { status: 'pending', fn: QualifiedName.parse('hub/run_status') }, limit: 1 })).items.length > 0);
      const sender = await newChat('Helper chat');
      provider.script(calls([['hub__chat_send', { to: [target], text: 'Also check run_k.' }]]), says('Sent.'));
      const asking = await askedToSend(sender, 'Tell the busy chat to check run_k too.');
      // the card says it joins the turn the chat is running
      expect(asking.approval.preview?.parts.find((part) => part.type === 'chats')).toMatchObject({ chats: [{ key: target, delivery: 'joined' }] });
      await execution.policies.answer(asking.approval.id, { by: ADA, approve: true, remember: 'once', answer: [target] });
      await settled(asking.turn);
      const result = ChatSendResult.parse(resultOf((await runsOf(asking.turn, CHAT_SEND_FN))[0]));
      expect(result.chats[0]?.delivered).toBe('joined');
      const message = await store.table('messages').get(result.chats[0]?.message ?? 'none');
      expect(message).toMatchObject({ turn: sent.turn, joined: true, received: { key: sender, kind: 'chat' } });
      const from = provider.requests.length;
      provider.script(says('run_j and run_k do not exist.'));
      const approval = (await store.table('approvals').find({ where: { status: 'pending', fn: QualifiedName.parse('hub/run_status') }, limit: 1 })).items[0];
      if (approval === undefined) throw new Error('the approval went away');
      await execution.policies.answer(approval.id, { by: ADA, approve: true, remember: 'once' });
      await until('the busy turn to settle', async () => (await store.table('turns').get(sent.turn))?.status !== 'running');
      // one turn; its next step read the message as received
      expect((await store.table('turns').find({ where: { session: target }, limit: 5 })).items).toHaveLength(1);
      expect(asked('<received_message from_key=\\"' + sender, from)).toBe(true);
      expect(asked('Also check run_k.', from)).toBe(true);
    } finally {
      await store.table('policies').remove(policy);
    }
  });

  it('carries a stopped subagent on with the message, and its answer goes back to the chat that started it', async () => {
    const { store, chat, clock } = running.services;
    provider.script(calls([['hub__subagent', { command: 'Check run run_s.', limits: { maxSteps: 1 } }]]), calls([['hub__run_status', { run: 'run_s' }]]), says('The helper stopped early.'));
    const parent = await newChat('Subagent parent');
    const parentTurn = await say(parent, 'Check run_s with a helper.');
    const sub = SubagentResult.parse(resultOf((await runsOf(parentTurn, QualifiedName.parse('hub/subagent')))[0]));
    expect(sub.status).toBe('stopped');
    const sender = await newChat('Another chat');
    const from = provider.requests.length;
    provider.script(says('run_s does not exist.'), says('Update: the helper says run_s does not exist.'));
    const fake: Pick<Run, 'id' | 'turn'> = { id: RunId.parse(mintId('run')), turn: TurnId.parse(mintId('turn')) };
    const result = await sendToChat(
      { store, turns: chat.turns, clock, chainMax: 6 },
      { run: fake, person: ADA, chat: await store.table('sessions').get(sender), client: CLIENT },
      await sessionOf(sub.session), 'Say what you found so far.',
    );
    expect(result).toMatchObject({ key: sub.session, delivered: 'resumed' });
    // its answer goes to the chat that started it, not to the sender
    expect(result.note).toBe('It had stopped: it carries on now with your message as what to do next. Its answer goes back to the chat that started it, not to you: you hear back only if it replies to you (a message received here).');
    // its new turn starts with the message, marked as received, and its model reads it so
    await until('the subagent\'s new turn', async () => (await store.table('turns').find({ where: { session: sub.session }, limit: 5 })).items.length === 2);
    const turns = (await store.table('turns').find({ where: { session: sub.session }, order: [['createdAt', 'desc']], limit: 1 })).items;
    const first = await store.table('messages').get(turns[0]?.message ?? 'none');
    expect(first).toMatchObject({ received: { key: sender, name: 'Another chat', kind: 'chat' } });
    await until('the parent to hear back', async () => JSON.stringify((await store.table('sessions').get(parent))?.transcript).includes('run_s does not exist.'), 2_000);
    expect(asked('<received_message from_key=\\"' + sender, from)).toBe(true);
    // a second message while it carries on joins its work, or waits for it: never a second carry-on
    const resumes = (await store.table('runs').find({ where: { fn: QualifiedName.parse('hub/subagent') }, limit: 50 })).items.filter((one) => JSON.stringify(one.args).includes(`"resume":"${sub.session}"`));
    expect(resumes).toHaveLength(1);
    expect(resumes[0]?.key.startsWith(`${SUBAGENT_KEY}.resume.`)).toBe(true);
  });

  it('is refused from a Read-only chat, into the chat itself, and into a chat shared to read', async () => {
    const { store, chat } = running.services;
    const target = await newChat('Somewhere');
    const reader = await newChat('Read only chat');
    await store.table('sessions').update(reader, { fnMode: 'read' });
    provider.script(calls([['hub__chat_send', { to: [target], text: 'Hello there.' }]]), says('I can\'t send from here.'));
    const turn = await say(reader, 'Tell the other chat hello.');
    // a Read-only chat isn't given it at all (a write), so the call goes nowhere
    const refused = (await runsOf(turn, CHAT_SEND_FN))[0];
    expect(refused?.status).not.toBe('done');
    expect(JSON.stringify(refused?.outcome)).toMatch(/not found|read mode/);
    expect((await store.table('messages').find({ where: { session: target }, limit: 5 })).items).toHaveLength(0);
    // into itself, and into a chat Bo shares with Ada to read: refused with why
    const self = await newChat('Me');
    provider.script(calls([['hub__chat_send', { to: [self], text: 'Echo.' }]]), says('That is this chat.'));
    const selfTurn = await say(self, 'Send yourself a note.');
    expect(JSON.stringify((await runsOf(selfTurn, CHAT_SEND_FN))[0]?.outcome)).toContain('chat you are in');
    const bos = await newChat('Bo reads', BO);
    await chat.sessions.share(bos, ADA, 'view', BO);
    provider.script(calls([['hub__chat_send', { to: [bos], text: 'Hi Bo.' }]]), says('Can\'t.'));
    const viewTurn = await say(await newChat('Ada again'), 'Tell Bo\'s chat hi.');
    expect(JSON.stringify((await runsOf(viewTurn, CHAT_SEND_FN))[0]?.outcome)).toContain('read only');
    // Bo's private chat is not there at all
    const hidden = await newChat('Bo hidden', BO);
    provider.script(calls([['hub__chat_send', { to: [hidden], text: 'Psst.' }]]), says('No such chat.'));
    const hiddenTurn = await say(await newChat('Ada once more'), 'Message that chat.');
    expect(JSON.stringify((await runsOf(hiddenTurn, CHAT_SEND_FN))[0]?.outcome)).toContain('no chat');
    expect((await store.table('messages').find({ where: { session: hidden }, limit: 5 })).items).toHaveLength(0);
  });
});

describe('sending and the chat\'s mode', () => {
  it('is a write that always asks: refused in a Read-only chat, a card in every other mode, Auto and Full access included, never the classifier\'s', async () => {
    const fn: FnRecord | undefined = await running.services.catalog.fn(CHAT_SEND_FN);
    if (fn === undefined) throw new Error('no hub/chat_send');
    expect(fn.decl.effects?.mode).toBe('write');
    expect(fn.decl.approval).toEqual({ preview: true, remember: true });
    expect(fallback(fn)).toEqual({ effect: 'ask', approver: { by: 'turn-user' } });
    const classified: string[] = [];
    const gate = new SessionModeGate(
      () => ({ modes: (names) => Promise.resolve(new Map(names.map((name): [QualifiedName, 'write'] => [name, 'write']))), registry: () => Promise.resolve(new Map()) }),
      () => ({ classify: (input) => { classified.push(input.fn.name); return Promise.resolve({ allow: true, reason: 'fine' }); } }),
    );
    const session = (fnMode: Session['fnMode']): Session => ({
      id: SessionId.parse(mintId('session')), title: '', owner: ADA, agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle', transcript: [],
      createdAt: 0, updatedAt: 0, archived: false, ...(fnMode === undefined ? {} : { fnMode }),
    });
    const check = async (mode: Session['fnMode']) => (await gate.check({ session: session(mode), fn, args: {}, run: RunId.parse('run_1'), flags: [] })).effect;
    expect(await check('read')).toBe('refuse');
    expect(await check('none')).toBe('refuse');
    expect(await check('write')).toBe('pass');
    // Auto and Full access pass it on to its card: never allowed by the mode
    expect(await check('auto')).toBe('pass');
    expect(await check('full')).toBe('pass');
    expect(await check(undefined)).toBe('pass');
    expect(classified).toEqual([]);
  });
});

/** Send to some chats from a chat in a mode; resolves with the card. */
async function cardFor(mode: Session['fnMode'], targets: readonly SessionId[], title: string): Promise<{ sender: SessionId; turn: TurnId; approval: Approval }> {
  const sender = await newChat(title);
  if (mode !== undefined) await running.services.store.table('sessions').update(sender, { fnMode: mode });
  provider.script(calls([['hub__chat_send', { to: [...targets], text: 'The board review moved to Friday.' }]]), says('Asked.'));
  return { sender, ...await askedToSend(sender, 'Tell my chats the board review moved.') };
}

/** The chats a card lists. */
function chatsOn(approval: Approval): ChatSendTarget[] {
  const part = approval.preview?.parts.find((one) => one.type === 'chats');
  return part?.type === 'chats' ? part.chats : [];
}

/** The messages a chat holds that were received from a sender. */
async function receivedIn(session: SessionId, from: SessionId): Promise<number> {
  return (await running.services.store.table('messages').find({ where: { session }, limit: 50 })).items.filter((one) => one.received?.key === from).length;
}

describe('a message to many chats', () => {
  it('asks with each chat on the card even in Auto and Full access, and sends only to the ones the person ticks', async () => {
    const { store, execution } = running.services;
    provider.script(says('Ok.'), says('Ok.'));
    const one = await newChat('Pick one');
    const two = await newChat('Pick two');
    await say(one, 'Hi.');
    await say(two, 'Hi.');
    for (const mode of ['auto', 'full'] as const) {
      const { sender, turn, approval } = await cardFor(mode, [one, two], `Sender ${mode}`);
      expect(chatsOn(approval).map((chat) => [chat.key, chat.cantSend === undefined])).toEqual([[one, true], [two, true]]);
      expect(chatsOn(approval)[0]).toMatchObject({ name: 'Pick one', kind: 'chat', status: 'idle', delivery: 'started' });
      expect(chatsOn(approval)[0]?.updated).toBe('just now');
      expect(approval.ask).toMatchObject({ into: 'to', remember: true });
      expect(approval.preview?.parts.some((part) => part.type === 'text' && part.text.includes(mode === 'full' ? 'even with Full access' : 'auto mode doesn\'t decide it'))).toBe(true);
      // the person ticks only the second
      provider.script(says('Noted.'));
      await execution.policies.answer(approval.id, { by: ADA, approve: true, remember: 'once', answer: [two] });
      await settled(turn);
      const result = ChatSendResult.parse(resultOf((await runsOf(turn, CHAT_SEND_FN))[0]));
      expect(result.chats.map((chat) => [chat.key, chat.outcome])).toEqual([[two, 'sent'], [one, 'skipped']]);
      expect(await receivedIn(one, sender)).toBe(0);
      await until('the message in the ticked chat', async () => await receivedIn(two, sender) === 1);
      await until('its turn to settle', async () => (await store.table('turns').find({ where: { session: two, status: 'running' }, limit: 1 })).items.length === 0);
    }
  });

  it('sends to none when the person denies the card', async () => {
    const target = await newChat('Deny target');
    const { sender, turn, approval } = await cardFor(undefined, [target], 'Deny sender');
    await running.services.execution.policies.answer(approval.id, { by: ADA, approve: false, remember: 'once', reason: 'Not now.' });
    await settled(turn);
    expect((await runsOf(turn, CHAT_SEND_FN))[0]?.status).toBe('cancelled');
    expect(await receivedIn(target, sender)).toBe(0);
  });

  it('lists an archived chat as archived on the card, and refuses it when no card asked', async () => {
    const { store, chat, clock } = running.services;
    const archived = await newChat('Archived target');
    await chat.sessions.update(archived, { archived: true }, ADA);
    const { approval, turn } = await cardFor(undefined, [archived], 'Archive sender');
    expect(chatsOn(approval)).toMatchObject([{ key: archived, archived: true, unticked: 'archived' }]);
    expect(approval.preview?.parts.some((part) => part.type === 'text' && part.text.includes('archived'))).toBe(true);
    await running.services.execution.policies.answer(approval.id, { by: ADA, approve: false, remember: 'once' });
    await settled(turn);
    // with no card (the person's "always allow"), an archived chat isn't woken
    const fake: Pick<Run, 'id' | 'turn'> = { id: RunId.parse(mintId('run')), turn: TurnId.parse(mintId('turn')) };
    const result = await sendToChats({ store, turns: chat.turns, clock, chainMax: 6 }, { run: fake, person: ADA, chat: undefined, client: CLIENT }, { to: [archived], text: 'Wake up.' }, undefined);
    expect(result.chats).toMatchObject([{ key: archived, outcome: 'refused' }]);
    expect(result.chats[0]?.note).toContain('archived');
  });

  it('skips the card when the person said "Always" for it, and an admin\'s deny still wins', async () => {
    const { store, execution } = running.services;
    const target = await newChat('Always target');
    const first = await cardFor('full', [target], 'Always sender');
    // "Always" on the card: a rule of the person's own for the fn
    provider.script(says('Noted.'));
    await execution.policies.answer(first.approval.id, { by: ADA, approve: true, remember: 'always', answer: [target] });
    await settled(first.turn);
    const own = (await store.table('policies').find({ where: { createdBy: ADA }, limit: 50 })).items.find((policy) => policy.target.fn === CHAT_SEND_FN);
    expect(own).toMatchObject({ subject: { actor: ADA }, decision: { effect: 'allow' } });
    try {
      // the next send goes without a card, to every chat named
      const sender = await newChat('Always again');
      provider.script(calls([['hub__chat_send', { to: [target], text: 'And again.' }]]), says('Sent.'), says('Noted.'));
      const turn = await say(sender, 'Tell it again.');
      const run = (await runsOf(turn, CHAT_SEND_FN))[0];
      expect(run?.status).toBe('done');
      expect((await store.table('approvals').find({ where: { run: run?.id ?? 'none' }, limit: 1 })).items).toHaveLength(0);
      expect(ChatSendResult.parse(resultOf(run)).chats).toMatchObject([{ key: target, outcome: 'sent' }]);
      // an admin's deny wins over the person's own allow
      const deny = PolicyId.parse(mintId('policy'));
      await store.table('policies').insert({
        id: deny, description: 'no chat messages', subject: { everyone: true }, target: { fn: CHAT_SEND_FN }, decision: { effect: 'deny', reason: 'Messages between chats are off here.' }, priority: 10, createdBy: ADA, createdAt: 1,
      });
      try {
        provider.script(calls([['hub__chat_send', { to: [target], text: 'Once more.' }]]), says('Refused.'));
        const denied = await say(await newChat('Denied sender'), 'Tell it once more.');
        expect(JSON.stringify((await runsOf(denied, CHAT_SEND_FN))[0]?.outcome)).toContain('Messages between chats are off here.');
      } finally {
        await store.table('policies').remove(deny);
      }
    } finally {
      if (own !== undefined) await store.table('policies').remove(own.id);
    }
  });

  it('still asks when only an admin\'s broad allow matches (the person never said "Always")', async () => {
    const { store, execution } = running.services;
    const broad = PolicyId.parse(mintId('policy'));
    await store.table('policies').insert({
      id: broad, description: 'allow hub fns', subject: { everyone: true }, target: { fn: 'hub/*' }, decision: { effect: 'allow' }, priority: 5, createdBy: ADA, createdAt: 1,
    });
    try {
      const target = await newChat('Broad target');
      const { turn, approval } = await cardFor(undefined, [target], 'Broad sender');
      expect(approval.status).toBe('pending');
      await execution.policies.answer(approval.id, { by: ADA, approve: false, remember: 'once' });
      await settled(turn);
    } finally {
      await store.table('policies').remove(broad);
    }
  });
});

describe('the card\'s ticks', () => {
  it('starts archived chats and chats idle past the setting unticked, saying why; recent ones ticked', async () => {
    const { store, chat } = running.services;
    provider.script(says('Hi.'), says('Hi.'));
    const recent = await newChat('Tick recent');
    const idle = await newChat('Tick idle');
    const gone = await newChat('Tick archived');
    await say(recent, 'Hello.');
    await say(idle, 'Hello.');
    await chat.sessions.update(gone, { archived: true }, ADA);
    // the idle chat's last activity is 9 days back: its messages and runs moved
    const nineDays = 9 * 86_400_000;
    for (const message of (await store.table('messages').find({ where: { session: idle }, limit: 10 })).items) await store.table('messages').update(message.id, { createdAt: message.createdAt - nineDays });
    for (const run of (await store.table('runs').find({ where: { session: idle }, limit: 10 })).items) {
      await store.table('runs').update(run.id, { createdAt: run.createdAt - nineDays, ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt - nineDays }), ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt - nineDays }) });
    }
    await store.table('sessions').update(idle, { createdAt: Date.now() - nineDays - 1_000 });
    const fake: Pick<Run, 'id' | 'turn'> = { id: RunId.parse(mintId('run')), turn: TurnId.parse(mintId('turn')) };
    const sender = { run: fake, person: ADA, chat: undefined, client: CLIENT };
    const targets = await sendTargets({ store, chainMax: 6, clock: () => Date.now(), idleUntick: 86_400_000 }, sender, { to: [recent, idle, gone] });
    expect(targets.map((one) => [one.key, one.unticked])).toEqual([[recent, undefined], [idle, 'idle 9 days'], [gone, 'archived']]);
    // with the setting off, only the archived one
    const off = await sendTargets({ store, chainMax: 6, clock: () => Date.now(), idleUntick: 0 }, sender, { to: [recent, idle, gone] });
    expect(off.map((one) => one.unticked)).toEqual([undefined, undefined, 'archived']);
  });
});

describe('when a chat was last active', () => {
  it('is its last message or run, from now in words, never its creation or archiving', async () => {
    const { store, chat } = running.services;
    provider.script(says('Hello.'));
    const quiet = await newChat('Quiet chat');
    await say(quiet, 'Hi.');
    const last = (await store.table('messages').find({ where: { session: quiet }, order: [['createdAt', 'desc']], limit: 1 })).items[0]?.createdAt ?? 0;
    // archiving moves updatedAt; it isn't activity
    await new Promise((resolve) => setTimeout(resolve, 30));
    const archivedAt = Date.now();
    await chat.sessions.update(quiet, { archived: true }, ADA);
    const at = async (now: number) => (await listChats(store, { viewer: ADA, now }, { text: 'quiet chat' })).chats[0];
    const base = (await at(Date.now()))?.updatedAt ?? 0;
    // its last message (or the run that wrote it, a moment later): not the archiving
    expect(base).toBeGreaterThanOrEqual(last);
    expect(base).toBeLessThan(archivedAt);
    expect((await store.table('sessions').get(quiet))?.updatedAt).toBeGreaterThanOrEqual(archivedAt);
    expect(await at(base + 2 * 60_000)).toMatchObject({ key: quiet, archived: true, updated: '2 min ago' });
    expect((await at(base + 3 * 3_600_000))?.updated).toBe('3 h ago');
    expect((await at(base + 4 * 86_400_000))?.updated).toBe('4 days ago');
    expect(agoWords(20_000)).toBe('just now');
    expect(agoWords(86_400_000)).toBe('1 day ago');
  });

  it('lists archived chats too, or only them, or none of them', async () => {
    const { store, chat } = running.services;
    const kept = await newChat('Filter kept');
    const gone = await newChat('Filter gone');
    await chat.sessions.update(gone, { archived: true }, ADA);
    const now = Date.now();
    const keys = async (archived?: 'include' | 'only' | 'exclude') => (await listChats(store, { viewer: ADA, now }, { text: 'filter', ...(archived === undefined ? {} : { archived }) })).chats.map((one) => one.key).sort();
    expect(await keys()).toEqual([kept, gone].sort());
    expect(await keys('include')).toEqual([kept, gone].sort());
    expect(await keys('only')).toEqual([gone]);
    expect(await keys('exclude')).toEqual([kept]);
    // a kept chat isn't marked
    expect((await listChats(store, { viewer: ADA, now }, { text: 'filter kept' })).chats[0]?.archived).toBeUndefined();
  });
});

describe('what the agent is told', () => {
  it('says sending costs a paid turn, cold when idle, and to message only recent chats that need it', async () => {
    const list = await running.services.catalog.fn(CHATS_LIST_FN);
    const send = await running.services.catalog.fn(CHAT_SEND_FN);
    for (const fn of [list, send]) {
      const words = `${fn?.decl.description ?? ''} ${fn?.decl.instructions ?? ''}`;
      expect(words).toContain('paid model turn');
      expect(words).toContain('cold');
      expect(words).toMatch(/active recently/);
      expect(words).toMatch(/archived/);
      expect(words).toMatch(/never send the same thing to many chats/i);
    }
    expect(send?.decl.instructions).toContain('always asked first');
    // a chat answers in its own chat: never told an answer is sure to come back
    expect(send?.decl.instructions).not.toMatch(/any answer comes later/i);
    expect(send?.decl.instructions).toContain('you hear back only if its agent chooses to reply with hub/chat_send');
    expect(send?.decl.instructions).toContain('A subagent\'s answer goes to the chat that started it');
    const context = readFileSync(join(import.meta.dirname, '..', '..', 'context', 'earlier_chats.md'), 'utf8');
    expect(context).toContain('paid model turn');
    expect(context).toContain('cold');
    expect(context).toMatch(/archived/);
    expect(context).toMatch(/recently/);
    expect(context).toContain('you hear back only if its agent replies with hub/chat_send');
  });
});

describe('what a sent message says comes next', () => {
  const chatA = { id: SessionId.parse('ses_a') } as Session;
  const chatB = { id: SessionId.parse('ses_b') } as Session;
  const plain = { subagent: undefined };
  const subOfA = { subagent: { chat: chatA.id } } as Pick<Session, 'subagent'>;
  const sent = (n: number): ChatSent[] => Array.from({ length: n }, (_, i) => ({ key: `ses_${String(i)}`, name: `Chat ${String(i)}`, outcome: 'sent', note: '' }));

  it('says a chat answers in its own chat, a subagent in the chat that started it, and here only when the sender started it', () => {
    for (const delivered of ['joined', 'started'] as const) {
      expect(sentNote(delivered, { chat: chatB }, plain)).toContain('It answers in its own chat: you hear back only if it replies to you');
    }
    // a stopped subagent carried on (or a working one joined) by another chat: its answer goes to its own parent
    const other = sentNote('resumed', { chat: chatB }, subOfA);
    expect(other).toMatch(/^It had stopped: it carries on now with your message as what to do next\. /);
    expect(other).toContain('Its answer goes back to the chat that started it, not to you: you hear back only if it replies to you');
    expect(sentNote('resumed', { chat: undefined }, subOfA)).toContain('not to you');
    // ... by the chat that started it: the answer comes back here
    expect(sentNote('resumed', { chat: chatA }, subOfA)).toContain('Its answer comes back here, to the chat that started it.');
    expect(sentNote('joined', { chat: chatA }, subOfA)).not.toContain('replies to you');
  });

  it('sums it up per outcome: replies only if sent, answers here for this chat\'s own subagents, nothing when none was sent', () => {
    expect(sendNote(sent(1))).toBe('Sent to 1 chat. It answers in its own chat: you hear back only if it replies to you (a message received here). Don\'t send it again.');
    expect(sendNote(sent(2))).toBe('Sent to 2 chats. Each answers in its own chat: you hear back only from those that reply to you (as messages received here). Don\'t send it again.');
    expect(sendNote(sent(1), 1)).toBe('Sent to 1 chat. Its answer comes back here when it is done. Don\'t send it again.');
    expect(sendNote(sent(2), 2)).toContain('Their answers come back here when they are done.');
    expect(sendNote(sent(3), 1)).toContain('you hear back only from those that reply to you (as messages received here). The subagents this chat started answer here.');
    expect(sendNote([{ key: 'ses_x', name: 'X', outcome: 'skipped', note: '' }])).toBe('Sent to no chat; the person skipped 1.');
    expect(sendNote(sent(1))).not.toMatch(/any answer comes later/i);
  });
});

/** A reply that waits until `release` is called (to hold a model call open). */
function held(chunks: HeldChunk[]): { reply: () => Promise<HeldChunk[]>; release: () => void } {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return { reply: async () => { await gate; return chunks; }, release };
}

/** An agent run outside any chat, stored as the run service keeps it. */
function loopRun(fields: { fn: string; status: Run['status']; parent?: RunId; session?: SessionId; outcome?: Run['outcome']; createdAt: number; background?: boolean }): Run {
  const id = RunId.parse(mintId('run'));
  return RunRecord.parse({
    id, fn: fields.fn, fnVersion: '1', kind: AGENT_KIND, system: 'notes', root: fields.parent ?? id, ...(fields.parent === undefined ? {} : { parent: fields.parent }),
    turn: mintId('turn'), ...(fields.session === undefined ? {} : { session: fields.session }), key: 'k', actor: ADA, caller: ADA, args: {}, status: fields.status,
    allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: 'interactive', background: fields.background ?? false, attempt: 1, errors: [], stateChanges: [],
    createdAt: fields.createdAt, ...(fields.outcome === undefined ? {} : { outcome: fields.outcome, endedAt: fields.createdAt + 1 }),
  });
}

describe('model loops that aren\'t chats', () => {
  it('are listed with their kind, status and why they take no message; sending to one is refused', async () => {
    const { store } = running.services;
    const now = Date.now();
    const holder = await newChat('Notes chat');
    const working = loopRun({ fn: 'notes/summarize', status: 'running', createdAt: now + 1_000_000, background: true });
    const called = loopRun({ fn: 'notes/tidy', status: 'done', parent: RunId.parse(mintId('run')), session: holder, outcome: { status: 'done', result: 'ok' }, createdAt: now + 999_000 });
    const capped = loopRun({
      fn: 'notes/digest', status: 'failed', createdAt: now + 998_000,
      outcome: { status: 'failed', error: { class: 'caller', message: 'out of time', limit: limitHit('turn-time', 600_000) } },
    });
    const bos = { ...loopRun({ fn: 'notes/bos', status: 'running', createdAt: now + 1_001_000 }), actor: BO };
    for (const run of [working, called, capped, bos]) await store.table('runs').insert(run);
    const page = await listChats(store, { viewer: ADA, now }, { limit: 5 });
    const byKey = new Map(page.chats.map((one) => [one.key, one]));
    expect(byKey.has(bos.id)).toBe(false);
    expect(byKey.get(working.id)).toMatchObject({ name: 'Summarize', kind: 'agent_run', fn: 'notes/summarize', status: 'running', background: true, canSend: false, cantSend: NOT_A_CHAT });
    expect(byKey.get(called.id)).toMatchObject({ kind: 'llm_fn', status: 'done', parent: { key: holder, name: 'Notes chat' }, canSend: false });
    expect(byKey.get(capped.id)).toMatchObject({ kind: 'agent_run', status: 'stopped', stopped: { why: 'limit' } });
    // filtered by their kinds and statuses
    expect((await listChats(store, { viewer: ADA, now }, { kind: 'llm_fn' })).chats.every((one) => one.kind === 'llm_fn')).toBe(true);
    expect((await listChats(store, { viewer: ADA, now }, { kind: 'agent_run', status: ['running'] })).chats.map((one) => one.key)).toEqual([working.id]);
    // a chat's own agent run is never listed as a model loop: the chat stands for it
    expect((await listChats(store, { viewer: ADA, now }, { kind: 'agent_run', limit: 50 })).chats.every((one) => one.fn !== 'hub/chat')).toBe(true);
    // sending to one: refused, saying why
    const sender = await store.table('sessions').get(holder);
    const fake: Pick<Run, 'id' | 'turn'> = { id: RunId.parse(mintId('run')), turn: TurnId.parse(mintId('turn')) };
    await expect(checkTarget({ store, chainMax: 6 }, { run: fake, person: ADA, chat: sender, client: CLIENT }, working.id))
      .rejects.toMatchObject({ code: 'not-a-chat' });
    for (const run of [working, called, capped, bos]) await store.table('runs').remove(run.id);
  });
});

describe('a message to a working subagent', () => {
  it('joins its turn: it reads it at its next step as received, and its answer still goes back', async () => {
    const { store, chat, clock } = running.services;
    const slow = held(calls([['hub__run_status', { run: 'run_v' }]]));
    const first = provider.requests.length;
    provider.script(calls([['hub__subagent', { command: 'Check run run_v.' }]]), slow.reply, says('Done: run_v does not exist, kept it short.'), says('The helper says run_v does not exist.'));
    const parent = await newChat('Parent of a worker');
    const sent = await chat.turns.send({ session: parent, author: ADA, parts: [{ type: 'text', text: 'Check run_v with a helper.' }], client: CLIENT });
    await until('the subagent to ask its model', () => Promise.resolve(provider.requests.length >= first + 2));
    const call = (await runsOf(sent.turn, QualifiedName.parse('hub/subagent')))[0];
    const agent = (await store.table('runs').find({ where: { parent: call?.id ?? 'none', key: SUBAGENT_KEY }, limit: 1 })).items[0];
    if (agent?.session === undefined) throw new Error('no subagent chat');
    const sender = await newChat('Steering chat');
    const fake: Pick<Run, 'id' | 'turn'> = { id: RunId.parse(mintId('run')), turn: TurnId.parse(mintId('turn')) };
    const result = await sendToChat(
      { store, turns: chat.turns, clock, chainMax: 6 }, { run: fake, person: ADA, chat: await store.table('sessions').get(sender), client: CLIENT },
      await sessionOf(agent.session), 'Keep it short.',
    );
    expect(result).toMatchObject({ key: agent.session, delivered: 'joined' });
    expect(result.note).toContain('Its answer goes back to the chat that started it, not to you');
    const message = await store.table('messages').get(result.message ?? 'none');
    expect(message).toMatchObject({ turn: agent.turn, received: { key: sender, name: 'Steering chat', kind: 'chat' } });
    slow.release();
    await until('the parent turn to settle', async () => (await store.table('turns').get(sent.turn))?.status !== 'running');
    // read at its next step, in <received_message>, never as person_message; one turn; its answer went back
    expect(JSON.stringify(provider.requests.at(first + 2)?.messages)).toContain(`<received_message from_key=\\"${sender}\\"`);
    expect(JSON.stringify(provider.requests.at(first + 2)?.messages)).not.toContain('person_message');
    expect((await store.table('turns').find({ where: { session: agent.session }, limit: 5 })).items).toHaveLength(1);
    expect(SubagentResult.parse(resultOf(await store.table('runs').get(call?.id ?? 'none')))).toMatchObject({ status: 'done', answer: 'Done: run_v does not exist, kept it short.' });
  });
});

describe('two chats answering each other', () => {
  it('stop after the set number of messages since a person last wrote in either', async () => {
    const { store, chat, clock } = running.services;
    const a = await newChat('Ping');
    const b = await newChat('Pong');
    let at = Date.now();
    const put = async (session: SessionId, received: SessionId | undefined): Promise<void> => {
      at += 10;
      await store.table('messages').insert(ChatMessage.parse({
        id: MessageId.parse(mintId('message')), session, turn: mintId('turn'), author: ADA, role: 'user', parts: [{ type: 'text', text: 'm' }], runs: [], status: 'done', replyAll: false, answerers: [], createdAt: at,
        ...(received === undefined ? {} : { received: { key: received, name: received === a ? 'Ping' : 'Pong', kind: 'chat', sentAt: at } }),
      }));
    };
    await put(a, undefined); // the person asks in Ping
    await put(b, a);
    await put(a, b);
    await put(b, a);
    expect(await chainLength(store, a, b)).toBe(3);
    expect(await chainLength(store, b, a)).toBe(3);
    const fake: Pick<Run, 'id' | 'turn'> = { id: RunId.parse(mintId('run')), turn: TurnId.parse(mintId('turn')) };
    const deps = (chainMax: number) => ({ store, turns: chat.turns, clock, chainMax });
    const from = { run: fake, person: ADA, chat: await store.table('sessions').get(b), client: CLIENT };
    await expect(checkTarget(deps(3), from, a)).rejects.toMatchObject({ code: 'chain' });
    await expect(checkTarget(deps(3), from, a)).rejects.toThrow(/don't send more/);
    // the person writes in Pong: the chain starts again
    await put(b, undefined);
    expect(await chainLength(store, a, b)).toBe(0);
  });
});
