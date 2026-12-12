/**
 * The status of chats and model loops (`chat-messages.ts`) as `hub/chats_list` shows it, over an in-memory store:
 * waiting on a question, paused, how the last work ended; who may see and send in a chat; which agent runs are loops;
 * and how a sender reads to the chat it writes to. The send flows are in `boot/chat-message-fns.test.ts`.
 */
import { ActorId, IDS, limitHit, QualifiedName, SUBAGENT_KEY, type Run, type Session, type Turn } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { testStore } from '../testing.ts';
import { AGENT_KIND } from '../execution/index.ts';
import { chatStatus, isLoopRun, loopStatus, maySee, maySend, senderOf } from './chat-messages.ts';
import { gin, LIMITS, makeRun } from './testing.ts';

const ADA = ActorId.parse('act_ada');
const BO = ActorId.parse('act_bo');
const CY = ActorId.parse('act_cy');
const CHAT = IDS.session.parse('ses_chat');
const TURN = IDS.turn.parse('trn_1');

const session = (patch: Partial<Session> = {}): Session => ({
  id: CHAT, title: 'Plans', owner: ADA, agent: 'hub/chat', systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 0, updatedAt: 0, archived: false,
  participants: [{ actor: ADA, role: 'owner', notify: 'all', joinedAt: 0 }, { actor: BO, role: 'member', notify: 'all', joinedAt: 0 }, { actor: CY, role: 'viewer', notify: 'all', joinedAt: 0 }],
  ...patch,
});

const turn = (patch: Partial<Turn>): Turn => ({
  id: TURN, actor: ADA, user: { id: ADA, name: 'Ada', email: '', role: 'admin', groups: [], timeZone: 'UTC', locale: 'en' }, time: { now: 0, timeZone: 'UTC', local: '' },
  status: 'failed', limits: LIMITS, cost: 0, errors: 'feed-back', createdAt: 0, session: CHAT, ...patch,
});

const SCOPE: NonNullable<Session['subagent']> = { run: IDS.run.parse('run_call'), turn: TURN, level: 1, depthLeft: 0, limits: { maxSpend: 1, timeout: 60_000, depth: 1 } };

const run = (id: string, patch: Partial<Run> = {}): Run => makeRun({ id: IDS.run.parse(id), fn: QualifiedName.parse('fs/read'), turn: TURN, actor: ADA, session: CHAT, ...patch });

describe('who may see and send in a chat', () => {
  it('is its owner, a member to send, a viewer only to see, and for a subagent’s chat its owner alone', () => {
    const chat = session();
    expect([ADA, BO, CY, ActorId.parse('act_dee')].map((p) => [maySend(chat, p), maySee(chat, p)])).toEqual([[true, true], [true, true], [false, true], [false, false]]);
    const sub = session({ subagent: SCOPE });
    expect([maySend(sub, ADA), maySend(sub, BO), maySee(sub, BO)]).toEqual([true, false, false]);
  });
});

describe('model loops', () => {
  it('are agent runs outside a chat or called by another run, never a subagent’s agent', () => {
    expect(isLoopRun({ kind: 'native', key: 'k' })).toBe(false);
    expect(isLoopRun({ kind: AGENT_KIND, key: 'k' })).toBe(true);
    expect(isLoopRun({ kind: AGENT_KIND, key: 'k', session: CHAT })).toBe(false);
    expect(isLoopRun({ kind: AGENT_KIND, key: 'k', session: CHAT, parent: IDS.run.parse('run_p') })).toBe(true);
    expect(isLoopRun({ kind: AGENT_KIND, key: SUBAGENT_KEY, session: CHAT, parent: IDS.run.parse('run_p') })).toBe(false);
  });

  it('read as stopped for refused input, a limit or cancelling, and done otherwise', async () => {
    const store = await testStore();
    expect(await loopStatus(store, run('run_a', { status: 'invalid-input' }), 0)).toEqual({ status: 'stopped', stopped: { why: 'error', reason: 'Its input was refused.' } });
    expect(await loopStatus(store, run('run_b', { status: 'done', outcome: { status: 'done', result: null } }), 0)).toEqual({ status: 'done' });
    const limit = limitHit('turn-steps', 20);
    expect(await loopStatus(store, run('run_c', { status: 'failed', outcome: { status: 'failed', error: { class: 'fatal', message: 'stop', limit } } }), 0))
      .toEqual({ status: 'stopped', stopped: { why: 'limit', reason: 'It reached its steps per turn (20 steps).' } });
    expect(await loopStatus(store, run('run_d', { status: 'cancelled' }), 0)).toEqual({ status: 'stopped', stopped: { why: 'cancelled', reason: 'A person stopped it.' } });
  });
});

describe('a chat’s status', () => {
  it('waits on the oldest question its runs ask, naming the fn and for how long', async () => {
    const store = await testStore();
    await store.table('runs').insert(run('run_q', { status: 'waiting' }));
    await store.table('handlerCalls').insert({
      id: IDS.handlerCall.parse('hcl_1'), run: IDS.run.parse('run_q'), handler: 'confirm', args: {}, decl: { description: 'Sure?', args: gin({ name: 'any' }), returns: gin({ name: 'bool' }) },
      answerer: { user: ADA }, status: 'pending', createdAt: 1_000,
    });
    expect(await chatStatus(store, session(), 61_000)).toMatchObject({ status: 'waiting', waiting: { on: 'question', since: 1_000, fn: 'fs/read' } });
  });

  it('is paused when all its work is, or the chat is', async () => {
    const store = await testStore();
    expect(await chatStatus(store, session({ status: 'paused' }), 0)).toEqual({ status: 'paused' });
    await store.table('runs').insert(run('run_p', { status: 'paused' }));
    expect(await chatStatus(store, session(), 0)).toEqual({ status: 'paused' });
    await store.table('runs').insert(run('run_r', { status: 'running' }));
    expect(await chatStatus(store, session(), 0)).toEqual({ status: 'running' });
  });

  it('says how its last turn ended: stopped with its root’s error, or idle', async () => {
    const store = await testStore();
    expect(await chatStatus(store, session(), 0)).toEqual({ status: 'idle' });
    await store.table('turns').insert(turn({}));
    expect(await chatStatus(store, session(), 0)).toEqual({ status: 'stopped', stopped: { why: 'error', reason: 'It failed.' } });
    await store.table('runs').insert(run('run_root', { status: 'failed', outcome: { status: 'failed', error: { class: 'fatal', message: 'Disk full' } } }));
    await store.table('turns').update(TURN, { root: IDS.run.parse('run_root') });
    expect(await chatStatus(store, session(), 0)).toEqual({ status: 'stopped', stopped: { why: 'error', reason: 'Disk full' } });
    await store.table('turns').update(TURN, { status: 'done' });
    expect(await chatStatus(store, session(), 0)).toEqual({ status: 'idle' });
  });

  it('for a subagent, says how its last agent run ended', async () => {
    const store = await testStore();
    const sub = session({ subagent: SCOPE });
    expect(await chatStatus(store, sub, 0)).toEqual({ status: 'idle' });
    await store.table('runs').insert(run('run_agent', { kind: AGENT_KIND, key: SUBAGENT_KEY, status: 'cancelled', outcome: { status: 'cancelled', error: { class: 'caller', message: 'Bo stopped it.' } } }));
    expect(await chatStatus(store, sub, 0)).toEqual({ status: 'stopped', stopped: { why: 'cancelled', reason: 'Bo stopped it.' } });
  });
});

describe('a sender', () => {
  it('reads as its chat, its subagent’s chat, or the agent outside any chat', () => {
    const from = run('run_s');
    const client = { timeZone: 'UTC', locale: 'en', now: 0 };
    expect(senderOf({ chat: undefined, run: from, person: ADA, client }, 5)).toEqual({ name: 'An agent', kind: 'agent', sentAt: 5, run: from.id });
    expect(senderOf({ chat: undefined, agent: QualifiedName.parse('tools/research_helper'), run: from, person: ADA, client }, 5).kind).toBe('agent');
    expect(senderOf({ chat: session(), run: from, person: ADA, client }, 5)).toEqual({ key: CHAT, name: 'Plans', kind: 'chat', sentAt: 5, run: from.id });
    expect(senderOf({ chat: session({ subagent: { ...SCOPE, run: from.id } }), run: from, person: ADA, client }, 5).kind).toBe('subagent');
  });
});
