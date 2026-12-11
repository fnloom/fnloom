/**
 * Subagents of different chats seeing and messaging each other (`hub/chats_list`, `hub/chat_send`, `hub/subagent`), on
 * a hub with every real module (an in-memory database) and a scripted model that answers each agent from its own
 * script (`RoutedProvider`: a request goes to the agent whose marker its conversation starts with), so four agents can
 * work at once and each is stepped by the test.
 *
 * Chat A starts subagent SA and chat B starts subagent SB, for the same person. SA lists SB (a subagent under B, its
 * status), B, its own parent A, and itself as `here`; SB sees SA the same way. SA's message to a working SB joins its
 * turn and is read at its next step as `<received_message from_kind="subagent">`; to a stopped SB it carries SB on,
 * and SB's answer goes back to SB's parent B (not SA): SB replies to SA itself with `hub/chat_send` by SA's key, which
 * joins a working SA or carries a stopped SA on. Each send asks on a card shown in the subagent's parent chat (and its
 * own chat), naming the subagent; the person's "Always" skips it. Two subagents answering each other stop at the chain
 * limit. Another person's subagent is never listed or reachable; a subagent whose parent chat is archived is listed
 * as archived; a subagent in Read-only mode can't send; a chat's system and instance switches never take
 * `hub/chats_list` away.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Chunk, Request, Response } from '@aeye/core';
import { getResponseFromChunks } from '@aeye/core';
import type { ModelInfo, Provider } from '@aeye/ai';
import {
  ActorId, type Approval, CHAT_SEND_FN, CHATS_LIST_FN, ChatSendResult, ChatsListPage, mintId, QualifiedName, type Run, RunId, type SessionId, SessionInstances, SUBAGENT_KEY, SystemName, TurnId,
} from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { SCRIPTED_AS, TEST_MODEL, calls, says, type ScriptedReply } from '../execution/testing.ts';
import { checkTarget, listChats, sendTargets, sendToChats } from '../chat/chat-messages.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

/** The agents of this file, each known by the marker its conversation starts with. */
const ROUTES = ['ROUTE_CHATA', 'ROUTE_CHATB', 'ROUTE_SUBA', 'ROUTE_SUBB', 'ROUTE_BOCHAT', 'ROUTE_BOSUB', 'ROUTE_ROCHAT', 'ROUTE_ROSUB', 'ROUTE_SWCHAT'] as const;
type Route = typeof ROUTES[number];

/**
 * A scripted provider with a script per agent: a request goes to the route whose marker shows first in its messages
 * (an agent's own first message), and waits there until the test scripts a reply for it, so the test knows an agent
 * is working (a request waits) and steps each one. A request no route claims is answered "Ok.".
 */
class RoutedProvider implements Provider<Record<string, never>> {
  readonly name = 'scripted';
  readonly config: Record<string, never> = {};
  readonly requests: { readonly route: Route | 'other'; readonly request: Request }[] = [];
  models: ModelInfo[] = [TEST_MODEL];
  readonly #queues = new Map<Route, ScriptedReply[]>();
  readonly #pending = new Map<Route, number>();
  #wake: (() => void)[] = [];
  #drained = false;

  script(route: Route, ...replies: ScriptedReply[]): void {
    this.#queues.set(route, [...(this.#queues.get(route) ?? []), ...replies]);
    this.#alarm();
  }

  /** Whether an agent's request waits for a reply (it is working, at a step). */
  waiting(route: Route): boolean {
    return (this.#pending.get(route) ?? 0) > 0 && (this.#queues.get(route) ?? []).length === 0;
  }

  /** The requests an agent has made, oldest first. */
  of(route: Route): Request[] {
    return this.requests.filter((one) => one.route === route).map((one) => one.request);
  }

  /** Answer every request from now on that has no reply scripted "Ok." (the hub's stop). */
  drain(): void {
    this.#drained = true;
    this.#alarm();
  }

  checkHealth(): Promise<boolean> {
    return Promise.resolve(true);
  }

  listModels(): Promise<ModelInfo[]> {
    return Promise.resolve(this.models);
  }

  createStreamer() {
    return (request: Request, _ctx: unknown, _metadata?: unknown, signal?: AbortSignal): AsyncGenerator<Chunk, Response> => this.#stream(request, signal);
  }

  #alarm(): void {
    const wake = this.#wake;
    this.#wake = [];
    for (const one of wake) one();
  }

  #route(request: Request): Route | 'other' {
    const text = JSON.stringify(request.messages);
    let best: { route: Route; at: number } | undefined;
    for (const route of ROUTES) {
      const at = text.indexOf(route);
      if (at >= 0 && (best === undefined || at < best.at)) best = { route, at };
    }
    return best?.route ?? 'other';
  }

  async #next(route: Route | 'other'): Promise<ScriptedReply> {
    if (route === 'other') return says('Ok.');
    this.#pending.set(route, (this.#pending.get(route) ?? 0) + 1);
    try {
      for (;;) {
        const queue = this.#queues.get(route) ?? [];
        const next = queue.shift();
        if (next !== undefined) return next;
        if (this.#drained) return says('Ok.');
        await new Promise<void>((resolve) => { this.#wake.push(resolve); });
      }
    } finally {
      this.#pending.set(route, (this.#pending.get(route) ?? 1) - 1);
    }
  }

  async *#stream(request: Request, signal: AbortSignal | undefined): AsyncGenerator<Chunk, Response> {
    const route = this.#route(request);
    this.requests.push({ route, request });
    const next = await this.#next(route);
    const reply = typeof next === 'function' ? await next() : next;
    if (reply instanceof Error) throw reply;
    const sent: Chunk[] = [];
    for (const chunk of reply) {
      await Promise.resolve();
      if (signal?.aborted === true) break;
      if (chunk instanceof Error) throw chunk;
      sent.push(chunk);
      yield chunk;
    }
    return getResponseFromChunks(sent, TEST_MODEL);
  }
}

const dir = mkdtempSync(join(tmpdir(), 'harness-submsg-'));
let running: RunningHub;
const provider = new RoutedProvider();
const ADA = ActorId.parse(mintId('actor'));
const BO = ActorId.parse(mintId('actor'));
const CLIENT = { timeZone: 'UTC', locale: 'en', now: 0 };
/** Two subagents may send each other this many messages since a person last wrote in either. */
const CHAIN_MAX = 4;

beforeAll(async () => {
  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => TEST_KEYS.jwtSecret, vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      queueEnv: { ...base.queueEnv, FNLOOM_LLM_CONCURRENCY: 16 },
      chatEnv: { ...base.chatEnv, FNLOOM_CHAT_SEND_CHAIN_MAX: CHAIN_MAX },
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
  provider.drain();
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function until(what: string, done: () => Promise<boolean> | boolean, tries = 1_500): Promise<void> {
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

/** Send a person's message in a chat (its turn runs on). */
async function write(session: SessionId, text: string, author: ActorId = ADA): Promise<TurnId> {
  return (await running.services.chat.turns.send({ session, author, parts: [{ type: 'text', text }], client: CLIENT })).turn;
}

/** Whether nothing works in a chat: no turn running. */
async function quiet(session: SessionId): Promise<boolean> {
  return (await running.services.store.table('turns').find({ where: { session, status: 'running' }, limit: 1 })).items.length === 0;
}

/** The runs of a fn in a chat, oldest first. */
async function runsIn(session: SessionId, fn: QualifiedName): Promise<Run[]> {
  return (await running.services.store.table('runs').find({ where: { session, fn }, order: [['createdAt', 'asc']], limit: 50 })).items;
}

/** The subagent chat a chat's (first) `hub/subagent` call started. */
async function subagentOf(session: SessionId): Promise<SessionId> {
  const { store } = running.services;
  let found: SessionId | undefined;
  await until('the subagent to start', async () => {
    const call = (await runsIn(session, QualifiedName.parse('hub/subagent')))[0];
    const agent = call === undefined ? undefined : (await store.table('runs').find({ where: { parent: call.id, key: SUBAGENT_KEY }, limit: 1 })).items[0];
    found = agent?.session;
    return found !== undefined;
  });
  if (found === undefined) throw new Error('no subagent');
  return found;
}

/** Whether a subagent's agent is working (an agent run of its not settled). */
async function working(subagent: SessionId): Promise<boolean> {
  const runs = (await running.services.store.table('runs').find({ where: { session: subagent, key: SUBAGENT_KEY }, limit: 20 })).items;
  return runs.some((run) => run.status === 'running' || run.status === 'queued' || run.status === 'awaiting-approval' || run.status === 'paused');
}

/** A done run's result. */
function resultOf(run: Run | undefined): unknown {
  return run?.outcome?.status === 'done' ? run.outcome.result : undefined;
}

/** The `nth` run of a fn in a chat, once it has settled. */
async function settledRun(session: SessionId, fn: QualifiedName, nth: number): Promise<Run> {
  let run: Run | undefined;
  await until(`${fn} #${String(nth)} to settle`, async () => {
    run = (await runsIn(session, fn))[nth];
    return run !== undefined && ['done', 'failed', 'cancelled', 'invalid-input'].includes(run.status);
  });
  if (run === undefined) throw new Error('no run');
  return run;
}

/** The pending card of the `nth` `hub/chat_send` run in a chat. */
async function cardOf(session: SessionId, nth: number): Promise<{ run: Run; approval: Approval }> {
  let found: { run: Run; approval: Approval } | undefined;
  await until('the chat_send card', async () => {
    const run = (await runsIn(session, CHAT_SEND_FN))[nth];
    const approval = run === undefined ? undefined : (await running.services.store.table('approvals').find({ where: { run: run.id, status: 'pending' }, limit: 1 })).items[0];
    found = run === undefined || approval === undefined ? undefined : { run, approval };
    return found !== undefined;
  });
  if (found === undefined) throw new Error('no card');
  return found;
}

/** The last request an agent made, as JSON (attribute quotes escaped as `\"`). */
function lastAsked(route: Route): string {
  return JSON.stringify(provider.of(route).at(-1)?.messages ?? []);
}

/** A received message's opening as a request's JSON holds it. */
function receivedFrom(key: SessionId, kind: 'chat' | 'subagent'): RegExp {
  return new RegExp(`<received_message from_key=\\\\"${key}\\\\" from=\\\\"[^\\\\]*\\\\" from_kind=\\\\"${kind}\\\\"`);
}

describe('subagents of two chats', () => {
  let chatA: SessionId;
  let chatB: SessionId;
  let subA: SessionId;
  let subB: SessionId;
  const approvals: { session?: SessionId; also?: SessionId; approval: Approval }[] = [];

  it('start: chat A starts SA, chat B starts SB, both working', async () => {
    running.services.bus.subscribe('approval', (event) => { approvals.push(event); });
    chatA = await newChat('Chat A');
    chatB = await newChat('Chat B');
    provider.script('ROUTE_CHATA', calls([['hub__subagent', { command: 'ROUTE_SUBA: research the launch venue.' }]]));
    provider.script('ROUTE_CHATB', calls([['hub__subagent', { command: 'ROUTE_SUBB: research the launch date.' }]]));
    await write(chatA, 'ROUTE_CHATA: hand the venue research to a helper.');
    await write(chatB, 'ROUTE_CHATB: hand the date research to a helper.');
    subA = await subagentOf(chatA);
    subB = await subagentOf(chatB);
    await until('both subagents to ask their model', () => provider.waiting('ROUTE_SUBA') && provider.waiting('ROUTE_SUBB'));
  });

  it('SA sees SB (a subagent under B, running), chat B, its parent A, and itself as `here`; SB sees SA the same way', async () => {
    provider.script('ROUTE_SUBA', calls([['hub__chats_list', { limit: 50 }]]));
    provider.script('ROUTE_SUBB', calls([['hub__chats_list', { limit: 50 }]]));
    const fromA = ChatsListPage.parse(resultOf(await settledRun(subA, CHATS_LIST_FN, 0)));
    const fromB = ChatsListPage.parse(resultOf(await settledRun(subB, CHATS_LIST_FN, 0)));
    const titleA = (await running.services.store.table('sessions').get(subA))?.title ?? '';
    const titleB = (await running.services.store.table('sessions').get(subB))?.title ?? '';
    expect(titleA).toContain('ROUTE_SUBA');
    for (const [page, self, selfTitle, other, otherParent, ownParent] of [
      [fromA, subA, titleA, subB, chatB, chatA], [fromB, subB, titleB, subA, chatA, chatB],
    ] as const) {
      const byKey = new Map(page.chats.map((one) => [one.key, one]));
      expect(page.here).toEqual({ key: self, name: selfTitle });
      expect(byKey.has(self)).toBe(false);
      expect(byKey.get(other)).toMatchObject({ kind: 'subagent', status: 'running', parent: { key: otherParent, name: otherParent === chatA ? 'Chat A' : 'Chat B' }, canSend: true });
      expect(byKey.get(otherParent)).toMatchObject({ kind: 'chat', name: otherParent === chatA ? 'Chat A' : 'Chat B', status: 'running', canSend: true });
      expect(byKey.get(ownParent)).toMatchObject({ kind: 'chat', status: 'running', canSend: true });
    }
    await until('both to ask again', () => provider.waiting('ROUTE_SUBA') && provider.waiting('ROUTE_SUBB'));
  });

  it('SA → working SB: one card, in A and in SA\'s own chat, naming SA; the message joins SB\'s turn and SB reads it as from a subagent at its next step', async () => {
    const { store, execution } = running.services;
    provider.script('ROUTE_SUBA', calls([['hub__chat_send', { to: [subB], text: 'SA here: the venue holds 200. Which date suits?' }]]));
    const { run, approval } = await cardOf(subA, 0);
    // the card names the subagent that asks, and shows in its parent chat and its own
    expect(approval.subagent).toMatchObject({ session: subA });
    expect(approval.subagent?.title).toContain('ROUTE_SUBA');
    expect(approvals.find((one) => one.approval.id === approval.id)).toMatchObject({ session: chatA, also: subA });
    const chats = approval.preview?.parts.find((part) => part.type === 'chats');
    expect(chats).toMatchObject({ chats: [{ key: subB, kind: 'subagent', status: 'running', delivery: 'joined' }] });
    const turnsBefore = (await store.table('turns').find({ where: { session: subB }, limit: 10 })).items.length;
    await execution.policies.answer(approval.id, { by: ADA, approve: true, remember: 'once', answer: [subB] });
    const sent = ChatSendResult.parse(resultOf(await settledRun(subA, CHAT_SEND_FN, 0)));
    expect(sent.chats).toMatchObject([{ key: subB, outcome: 'sent', delivered: 'joined' }]);
    const message = await store.table('messages').get(sent.chats[0]?.message ?? 'none');
    expect(message).toMatchObject({ session: subB, received: { key: subA, kind: 'subagent', run: run.id } });
    // SB's request that was out when it arrived didn't have it; its next step does
    provider.script('ROUTE_SUBB', calls([['hub__run_status', { run: 'run_none' }]]));
    await until('SB to step again', async () => (await runsIn(subB, QualifiedName.parse('hub/run_status'))).length === 1 && provider.waiting('ROUTE_SUBB'));
    expect(lastAsked('ROUTE_SUBB')).toMatch(receivedFrom(subA, 'subagent'));
    expect(lastAsked('ROUTE_SUBB')).toContain('the venue holds 200');
    expect((await store.table('turns').find({ where: { session: subB }, limit: 10 })).items).toHaveLength(turnsBefore);
  });

  it('SA → stopped SB: SB carries on with it, under B\'s call (its answer goes to B, not SA)', async () => {
    const { store, execution } = running.services;
    // SB finishes; B hears its answer and its turn ends
    provider.script('ROUTE_SUBB', says('SB: the 12th suits.'));
    provider.script('ROUTE_CHATB', says('B: the helper says the 12th.'));
    await until('SB to stop and B to settle', async () => !(await working(subB)) && await quiet(chatB));
    provider.script('ROUTE_SUBA', calls([['hub__chat_send', { to: [subB], text: 'SA again: can the 12th move to the 13th?' }]]));
    const { approval } = await cardOf(subA, 1);
    expect(approval.preview?.parts.find((part) => part.type === 'chats')).toMatchObject({ chats: [{ key: subB, kind: 'subagent', status: 'idle', delivery: 'resumed' }] });
    // "Always": a rule of the person's own, so the later sends ask no more
    await execution.policies.answer(approval.id, { by: ADA, approve: true, remember: 'always', answer: [subB] });
    const sent = ChatSendResult.parse(resultOf(await settledRun(subA, CHAT_SEND_FN, 1)));
    expect(sent.chats).toMatchObject([{ key: subB, outcome: 'sent', delivered: 'resumed' }]);
    expect(sent.chats[0]?.note).toContain('goes back to the chat that started it, not to you');
    await until('SB to work again', () => provider.waiting('ROUTE_SUBB'));
    expect(lastAsked('ROUTE_SUBB')).toMatch(receivedFrom(subA, 'subagent'));
    expect(lastAsked('ROUTE_SUBB')).toContain('can the 12th move to the 13th?');
    // the carry-on is a hub/subagent call made under B's agent (in B's first turn), so SB's answer goes to B
    const resume = (await store.table('runs').find({ where: { fn: QualifiedName.parse('hub/subagent') }, limit: 50 })).items.find((one) => JSON.stringify(one.args).includes(`"resume":"${subB}"`));
    expect(resume?.session).toBe(chatB);
  });

  it('SB replies to SA by its key: no card (the person\'s "Always"), and it joins SA\'s running turn', async () => {
    const { store } = running.services;
    provider.script('ROUTE_SUBB', calls([['hub__chat_send', { to: [subA], text: 'SB: yes, the 13th works too.' }]]));
    const run = await settledRun(subB, CHAT_SEND_FN, 0);
    expect((await store.table('approvals').find({ where: { run: run.id }, limit: 1 })).items).toHaveLength(0);
    const sent = ChatSendResult.parse(resultOf(run));
    expect(sent.chats).toMatchObject([{ key: subA, outcome: 'sent', delivered: 'joined' }]);
    // SA reads it at its next step
    provider.script('ROUTE_SUBA', calls([['hub__run_status', { run: 'run_none' }]]));
    await until('SA to step again', async () => (await runsIn(subA, QualifiedName.parse('hub/run_status'))).length === 1 && provider.waiting('ROUTE_SUBA'));
    expect(lastAsked('ROUTE_SUBA')).toMatch(receivedFrom(subB, 'subagent'));
    expect(lastAsked('ROUTE_SUBA')).toContain('the 13th works too');
  });

  it('SB → stopped SA: SA carries on with it, under A\'s call', async () => {
    const { store } = running.services;
    await until('SB to ask again', () => provider.waiting('ROUTE_SUBB'));
    provider.script('ROUTE_SUBA', says('SA: venue booked for the 13th.'));
    provider.script('ROUTE_CHATA', says('A: the helper booked the venue.'));
    await until('SA to stop and A to settle', async () => !(await working(subA)) && await quiet(chatA));
    provider.script('ROUTE_SUBB', calls([['hub__chat_send', { to: [subA], text: 'SB: please confirm the 13th in writing.' }]]));
    const sent = ChatSendResult.parse(resultOf(await settledRun(subB, CHAT_SEND_FN, 1)));
    expect(sent.chats).toMatchObject([{ key: subA, outcome: 'sent', delivered: 'resumed' }]);
    await until('SA to work again', () => provider.waiting('ROUTE_SUBA'));
    expect(lastAsked('ROUTE_SUBA')).toMatch(receivedFrom(subB, 'subagent'));
    expect(lastAsked('ROUTE_SUBA')).toContain('confirm the 13th in writing');
    const resume = (await store.table('runs').find({ where: { fn: QualifiedName.parse('hub/subagent') }, limit: 50 })).items.find((one) => JSON.stringify(one.args).includes(`"resume":"${subA}"`));
    expect(resume?.session).toBe(chatA);
  });

  it('stops two subagents answering each other at the chain limit', async () => {
    // SA→SB twice, SB→SA twice since a person (or a caller) last wrote in either: the limit
    provider.script('ROUTE_SUBA', calls([['hub__chat_send', { to: [subB], text: 'SA: and the catering?' }]]));
    const run = await settledRun(subA, CHAT_SEND_FN, 2);
    expect(JSON.stringify(run.outcome)).toContain('don\'t send more');
    expect((await running.services.store.table('messages').find({ where: { session: subB }, limit: 50 })).items.some((one) => JSON.stringify(one.parts).includes('the catering'))).toBe(false);
    // everyone finishes; the answers go to each subagent's parent
    provider.script('ROUTE_SUBA', says('SA: confirmed in writing.'));
    provider.script('ROUTE_SUBB', says('SB: done.'));
    provider.script('ROUTE_CHATA', says('A: confirmed.'), says('A: ok.'));
    provider.script('ROUTE_CHATB', says('B: done.'), says('B: ok.'));
    await until('everything to settle', async () => !(await working(subA)) && !(await working(subB)) && await quiet(chatA) && await quiet(chatB));
    // each carried-on subagent's answer went to its own parent chat, which took it in a turn of its own (paid)
    await until('B to hear SB\'s answer', () => provider.of('ROUTE_CHATB').some((request) => JSON.stringify(request.messages).includes('SB: done.')));
    await until('A to hear SA\'s answer', () => provider.of('ROUTE_CHATA').some((request) => JSON.stringify(request.messages).includes('SA: confirmed in writing.')));
    expect(provider.of('ROUTE_CHATA').some((request) => JSON.stringify(request.messages).includes('SB: done.'))).toBe(false);
    expect(provider.of('ROUTE_SUBA').some((request) => JSON.stringify(request.messages).includes('SB: done.'))).toBe(false);
  });

  it('a subagent whose parent chat is archived is listed as archived, filtered as archived, and starts unticked on the card', async () => {
    const { store, chat, clock } = running.services;
    await chat.sessions.update(chatB, { archived: true }, ADA);
    const now = Date.now();
    const page = await listChats(store, { viewer: ADA, self: subA, now }, { limit: 50 });
    expect(page.chats.find((one) => one.key === subB)).toMatchObject({ kind: 'subagent', archived: true });
    expect(page.chats.find((one) => one.key === chatB)).toMatchObject({ archived: true });
    expect((await listChats(store, { viewer: ADA, now }, { limit: 50, archived: 'exclude' })).chats.map((one) => one.key)).not.toContain(subB);
    expect((await listChats(store, { viewer: ADA, now }, { limit: 50, archived: 'only' })).chats.map((one) => one.key)).toContain(subB);
    expect((await listChats(store, { viewer: ADA, now }, { limit: 50, archived: 'only' })).chats.map((one) => one.key)).not.toContain(subA);
    const sender = { run: { id: RunId.parse(mintId('run')), turn: TurnId.parse(mintId('turn')) }, person: ADA, chat: await store.table('sessions').get(subA), client: CLIENT };
    expect(await sendTargets({ store, chainMax: 0, clock }, sender, { to: [subB] })).toMatchObject([{ key: subB, archived: true, unticked: 'archived' }]);
    // with no card (the person's "Always"), it isn't woken
    const result = await sendToChats({ store, turns: chat.turns, clock, chainMax: 0 }, sender, { to: [subB], text: 'Wake up.' }, undefined);
    expect(result.chats).toMatchObject([{ key: subB, outcome: 'refused' }]);
    await chat.sessions.update(chatB, { archived: false }, ADA);
  });

  it('never lists or reaches another person\'s subagent, even under a chat they share to send', async () => {
    const { store, chat } = running.services;
    const bos = await newChat('Bo chat', BO);
    provider.script('ROUTE_BOCHAT', calls([['hub__subagent', { command: 'ROUTE_BOSUB: count the chairs.' }]]), says('Bo: 40 chairs.'));
    provider.script('ROUTE_BOSUB', says('40 chairs.'));
    await write(bos, 'ROUTE_BOCHAT: count the chairs with a helper.', BO);
    const bosSub = await subagentOf(bos);
    await until('Bo\'s chat to settle', () => quiet(bos));
    await chat.sessions.share(bos, ADA, 'send', BO);
    const keys = (await listChats(store, { viewer: ADA, self: subA, now: Date.now() }, { limit: 50 })).chats.map((one) => one.key);
    expect(keys).toContain(bos);
    expect(keys).not.toContain(bosSub);
    const sender = { run: { id: RunId.parse(mintId('run')), turn: TurnId.parse(mintId('turn')) }, person: ADA, chat: await store.table('sessions').get(subA), client: CLIENT };
    await expect(checkTarget({ store, chainMax: 0 }, sender, bosSub)).rejects.toMatchObject({ code: 'not-found' });
    // nor through the fn, from Ada's subagent
    provider.script('ROUTE_SUBA', calls([['hub__chat_send', { to: [bosSub], text: 'How many chairs?' }]]), says('SA: no such chat.'));
    provider.script('ROUTE_CHATA', says('A: ok.'));
    await write(subA, 'ROUTE_SUBA_NOTE: ask Bo\'s helper about chairs.');
    const run = await settledRun(subA, CHAT_SEND_FN, 3);
    expect(JSON.stringify(run.outcome)).toContain('no chat');
    expect((await store.table('messages').find({ where: { session: bosSub }, limit: 50 })).items.some((one) => one.received !== undefined)).toBe(false);
    await until('A to settle', async () => !(await working(subA)) && await quiet(chatA));
  });
});

describe('a subagent in Read-only mode', () => {
  it('has no hub/chat_send: its call goes nowhere', async () => {
    const { store } = running.services;
    const target = await newChat('Somewhere else');
    const reader = await newChat('Reader chat');
    await store.table('sessions').update(reader, { fnMode: 'read' });
    provider.script('ROUTE_ROCHAT', calls([['hub__subagent', { command: 'ROUTE_ROSUB: tell the other chat hello.' }]]), says('RO: done.'));
    provider.script('ROUTE_ROSUB', calls([['hub__chat_send', { to: [target], text: 'Hello.' }]]), says('RO sub: I can\'t send.'));
    await write(reader, 'ROUTE_ROCHAT: have a helper say hello.');
    const sub = await subagentOf(reader);
    expect((await store.table('sessions').get(sub))?.fnMode).toBe('read');
    const run = await settledRun(sub, CHAT_SEND_FN, 0);
    expect(run.status).not.toBe('done');
    expect(JSON.stringify(run.outcome)).toMatch(/not found|read mode/);
    await until('the reader to settle', () => quiet(reader));
    expect((await store.table('messages').find({ where: { session: target }, limit: 5 })).items).toHaveLength(0);
  });
});

describe('a chat\'s system and instance switches', () => {
  it('never take hub/chats_list away', async () => {
    const { store, chat } = running.services;
    const switching = await newChat('Switching chat');
    provider.script('ROUTE_SWCHAT', says('Hi.'));
    await write(switching, 'ROUTE_SWCHAT: hello.');
    await until('the first turn', () => quiet(switching));
    // only one (absent) system on, and an instance picked for it
    await chat.sessions.update(switching, { systems: [SystemName.parse('weather')] }, ADA);
    await store.table('sessions').update(switching, { instances: SessionInstances.parse({ weather: ['north'] }) });
    provider.script('ROUTE_SWCHAT', calls([['hub__chats_list', {}]]), says('Listed.'));
    await write(switching, 'Which chats do I have?');
    const run = await settledRun(switching, CHATS_LIST_FN, 0);
    expect(run.status).toBe('done');
    expect(ChatsListPage.parse(resultOf(run)).here).toEqual({ key: switching, name: 'Switching chat' });
    await until('the second turn', () => quiet(switching));
    // and switched to none at all
    await chat.sessions.update(switching, { systems: [] }, ADA);
    provider.script('ROUTE_SWCHAT', calls([['hub__chats_list', {}]]), says('Listed.'));
    await write(switching, 'And now?');
    expect((await settledRun(switching, CHATS_LIST_FN, 1)).status).toBe('done');
    await until('the third turn', () => quiet(switching));
  });
});
