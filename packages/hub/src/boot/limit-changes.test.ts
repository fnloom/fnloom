/**
 * Changing limits from where they show (`chat/limit-changes.ts`) and carrying subagents on (`hub/subagent` with
 * `resume`), on a hub with every real module (an in-memory database) and a scripted model: a turn that ran out of time
 * says which limit stopped it and carries on with more; a chat keeps its own turn limits from now on, within the
 * admin's ceilings; a subagent's time is raised while it works; a stopped subagent is carried on by its caller with a
 * follow-up, or by the person (Continue, or a message written in its chat), its answer going back to the chat.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Chunk } from '@aeye/core';
import { ActorId, BudgetId, LIMITS_DEFAULT, mintId, PolicyId, QualifiedName, SubagentResult, SUBAGENT_KEY, type Run, type SessionId, type TurnId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, calls, says } from '../execution/testing.ts';
import { LimitChanges } from '../chat/limit-changes.ts';
import { unansweredMessages } from '../chat/support.ts';
import { subagentChats, subagentView } from '../chat/subagent-views.ts';
import { subagentProgress } from './subagent-fns.ts';
import { setLimitSettings } from '../execution/limit-settings.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-limits-'));
let running: RunningHub;
let changes: LimitChanges;
const provider = new ScriptedProvider();
const ADA = ActorId.parse(mintId('actor'));
const BO = ActorId.parse(mintId('actor'));
const CLIENT = { timeZone: 'UTC', locale: 'en', now: 0 };
const ADMIN = { id: ADA, role: 'admin' as const };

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
  const { store, execution, chat } = running.services;
  await store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  await store.table('actors').insert({ id: BO, kind: 'user', name: 'Bo', about: '', email: 'bo@example.com', role: 'member', createdAt: 1, disabled: false });
  changes = new LimitChanges({ store, clock: running.services.clock, log: running.services.log, runs: execution.runs, turns: chat.turns, notifications: chat.notifications, subagents: chat.subagents });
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

/** A reply that waits until `release` is called (to hold a model call open). */
function held(chunks: Chunk[]): { reply: () => Promise<Chunk[]>; release: () => void } {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return { reply: async () => { await gate; return chunks; }, release };
}

/** Send a message in a new chat; resolves once its turn has settled. */
async function chat(text: string, owner: ActorId = ADA): Promise<{ session: SessionId; turn: TurnId }> {
  const { chat: service, store } = running.services;
  const session = (await service.sessions.create({ owner })).id;
  const sent = await service.turns.send({ session, author: owner, parts: [{ type: 'text', text }], client: CLIENT });
  await until('the turn to settle', async () => (await store.table('turns').get(sent.turn))?.status !== 'running');
  return { session, turn: sent.turn };
}

/** A per-turn hub budget for the length of `body`. */
async function withTurnBudget(rule: { maxTime?: number; maxCost?: number }, body: () => Promise<void>): Promise<void> {
  const { store } = running.services;
  const id = BudgetId.parse(mintId('budget'));
  await store.table('budgets').insert({ id, target: { scope: 'hub' }, period: 'per-turn', maxCost: rule.maxCost ?? 10, ...(rule.maxTime === undefined ? {} : { maxTime: rule.maxTime }), onLimit: 'refuse', setBy: ADA });
  try {
    await body();
  } finally {
    await store.table('budgets').remove(id);
  }
}

async function subagentCall(turn: TurnId): Promise<Run> {
  const call = (await running.services.store.table('runs').find({ where: { turn, fn: QualifiedName.parse('hub/subagent') }, limit: 1 })).items[0];
  if (call === undefined) throw new Error('no hub/subagent run');
  return call;
}

function resultOf(run: Run | undefined): SubagentResult {
  return SubagentResult.parse(run?.outcome?.status === 'done' ? run.outcome.result : undefined);
}

describe('a turn that stops at a limit', () => {
  it('says which limit stopped it, and carries on at once with more time', async () => {
    await withTurnBudget({ maxTime: 1_500 }, async () => {
      const { store, chat: service } = running.services;
      const slow = held(says('Too late.'));
      provider.script(slow.reply, says('Done, with more time.'));
      const { session, turn } = await chat('Think about it for a while.');
      slow.release();
      expect((await store.table('turns').get(turn))?.status).toBe('failed');
      const controls = await service.sessions.controls(session);
      expect(controls.continueLastTurn).toBe(true);
      expect(controls.lastLimit).toMatchObject({ kind: 'turn-time', value: 1_500, unit: 'ms', changeBy: 'person', where: { place: 'turn', turn, session } });
      const changed = await changes.change({ kind: 'turn-time', value: 60_000, for: 'once', session, carryOn: true }, ADMIN);
      expect(changed).toMatchObject({ kind: 'turn-time', value: 60_000, carriedOn: 'continued' });
      expect(changed.message).toBe('The turn time is now 1 min. Carrying on.');
      await until('the turn to finish', async () => (await store.table('turns').get(turn))?.status === 'done');
      expect((await store.table('turns').get(turn))?.limits.turn.time).toBe(60_000);
    });
  });

  it('keeps a chat\'s own turn limits from now on: no ceiling out of the box, an admin\'s ceiling for anyone but an admin', async () => {
    const { store, execution } = running.services;
    provider.script(says('Hi.'));
    const { session } = await chat('Hi.', BO);
    const bo = { id: BO, role: 'member' as const };
    const user = { id: BO, name: 'Bo', email: 'bo@example.com', role: 'member' as const, timeZone: 'UTC', locale: 'en', groups: [] };
    // before the owner sets any: the env vars' defaults, said so
    const plain = await execution.limits.resolve({ user, session });
    expect(plain.turnFrom).toEqual({ time: 'env', cost: 'env' });
    // no ceiling out of the box: ten hours is ten hours
    const roomy = await changes.change({ kind: 'turn-time', value: 10 * 3_600_000, for: 'always', session }, bo);
    expect(roomy).toMatchObject({ value: 10 * 3_600_000 });
    expect(roomy.asked).toBeUndefined();
    expect(roomy.max).toBeUndefined();
    // an admin's ceiling of 24 h: asked over it, lowered to it, and said so
    await setLimitSettings(store, { ...LIMITS_DEFAULT, turn: { ceilings: { time: 24 * 3_600_000 } } }, ADA, 1);
    const asked = await changes.change({ kind: 'turn-time', value: 30 * 3_600_000, for: 'always', session }, bo).finally(() => store.table('hubOptions').remove('limits'));
    expect(asked).toMatchObject({ value: 24 * 3_600_000, asked: 30 * 3_600_000, max: 24 * 3_600_000 });
    expect(asked.message).toMatch(/now 24 h, the admin's ceiling \(you asked for 30 h\)/);
    await changes.change({ kind: 'turn-steps', value: 60, for: 'always', session }, bo);
    expect((await store.table('sessions').get(session))?.turnLimits).toEqual({ time: 24 * 3_600_000, steps: 60 });
    // the next turn in the chat gets them, said to be the chat's own
    const next = await execution.limits.resolve({ user, session });
    expect(next.turn).toMatchObject({ time: 24 * 3_600_000, steps: 60 });
    expect(next.turnFrom).toEqual({ time: 'chat', cost: 'env', steps: 'chat' });
    // someone else's chat, and a limit only an admin changes, are refused
    await expect(changes.change({ kind: 'turn-time', value: 60_000, for: 'once', session }, { id: ADA, role: 'member' })).rejects.toThrow(/No such chat/);
    await expect(changes.change({ kind: 'budget', value: 5, for: 'once', session }, bo)).rejects.toThrow(/by an admin/);
    // someone the chat is shared with may not raise its limits: only its owner or an admin
    const shared = await store.table('sessions').get(session);
    if (shared === undefined) throw new Error('no chat');
    const CY = ActorId.parse(mintId('actor'));
    await store.table('actors').insert({ id: CY, kind: 'user', name: 'Cy', about: '', email: 'cy@example.com', role: 'member', createdAt: 1, disabled: false });
    await store.table('sessions').update(session, { participants: [...shared.participants, { actor: CY, role: 'member', notify: 'all', joinedAt: 1 }] });
    await expect(changes.change({ kind: 'turn-time', value: 60_000, for: 'once', session }, { id: CY, role: 'member' })).rejects.toThrow(/owner or an admin/);
  });
});

describe('a subagent\'s limits', () => {
  it('raises its time while it works, so it goes on past what it had', async () => {
    const { store } = running.services;
    const slow = held(says('Found it in the end.'));
    provider.script(calls([['hub__subagent', { command: 'Look slowly.', limits: { timeout: 2_000 } }]]), slow.reply, says('The helper found it.'));
    const { chat: service } = running.services;
    const session = (await service.sessions.create({ owner: ADA })).id;
    const sent = await service.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'Look with a helper.' }], client: CLIENT });
    await until('the subagent to start', async () => (await store.table('runs').find({ where: { turn: sent.turn, fn: QualifiedName.parse('hub/subagent') }, limit: 1 })).items.length > 0);
    const call = await subagentCall(sent.turn);
    await until('its agent', async () => (await store.table('runs').find({ where: { parent: call.id, key: SUBAGENT_KEY }, limit: 1 })).items.length > 0);
    // its card: working, its limits, when its time runs out
    const before = await subagentView(store, { run: call.id }, ADMIN, Date.now());
    expect(before).toMatchObject({ call: call.id, working: true, parent: session, level: 1, limits: { timeout: 2_000 }, resumable: false });
    expect((before.endsAt ?? 0) - before.startedAt).toBe(2_000);
    const changed = await changes.change({ kind: 'subagent-time', value: 120_000, for: 'once', run: call.id }, ADMIN);
    expect((await subagentView(store, { run: call.id }, ADMIN, Date.now())).limits.timeout).toBe(120_000);
    expect(changed).toMatchObject({ value: 120_000 });
    expect(changed.carriedOn).toBeUndefined();
    // past its first two seconds, it is still working
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect((await store.table('runs').get(call.id))?.status).toBe('running');
    slow.release();
    await until('the turn to settle', async () => (await store.table('turns').get(sent.turn))?.status === 'done');
    const result = resultOf(await store.table('runs').get(call.id));
    expect(result).toMatchObject({ status: 'done', answer: 'Found it in the end.', limits: { timeout: 120_000 } });
  });

  it('is carried on by its caller with a follow-up: same chat, what it found kept, fresh limits', async () => {
    const { store } = running.services;
    // the scripted caller reads the stopped subagent's chat from its result, as a model would
    let own: string | undefined;
    const resumeIt = async (): Promise<Chunk[]> => {
      const stopped = (await store.table('sessions').find({ where: { subagentOf: { exists: true } }, order: [['createdAt', 'desc']], limit: 1 })).items[0];
      own = stopped?.id;
      return calls([['hub__subagent', { command: 'Now say what you found.', resume: own ?? '', limits: { maxSteps: 4 } }]]);
    };
    provider.script(
      calls([['hub__subagent', { command: 'Check run run_q.', limits: { maxSteps: 1 } }]]),
      calls([['hub__run_status', { run: 'run_q' }]]),
      resumeIt,
      says('run_q does not exist.'),
      says('The helper says run_q does not exist.'),
    );
    const { chat: service } = running.services;
    const session = (await service.sessions.create({ owner: ADA })).id;
    const sent = await service.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'Check run_q with a helper.' }], client: CLIENT });
    await until('the turn to settle', async () => (await store.table('turns').get(sent.turn))?.status !== 'running');
    const calls2 = (await store.table('runs').find({ where: { turn: sent.turn, fn: QualifiedName.parse('hub/subagent') }, order: [['createdAt', 'asc']], limit: 5 })).items;
    expect(calls2).toHaveLength(2);
    expect(resultOf(calls2[0])).toMatchObject({ status: 'stopped', session: own });
    const second = resultOf(calls2[1]);
    expect(second).toMatchObject({ status: 'done', answer: 'run_q does not exist.', session: own, limits: { maxSteps: 4 } });
    // one chat, two turns: its first message and the follow-up, and what it found the first time stays in it
    const turns = (await store.table('turns').find({ where: { session: own ?? 'none' }, limit: 5 })).items;
    expect(turns).toHaveLength(2);
    expect(JSON.stringify((await store.table('sessions').get(own ?? 'none'))?.transcript)).toContain('Now say what you found.');
    // a chat that isn't a stopped subagent's can't be resumed
    provider.script(calls([['hub__subagent', { command: 'Go on.', resume: session }]]), says('Could not.'));
    const bad = await chat('Resume the wrong thing.');
    const refused = await subagentCall(bad.turn);
    expect(refused.status).toBe('invalid-input');
    expect(JSON.stringify(refused.outcome)).toContain('no subagent');
  });

  it('is carried on by the person with more steps, and its answer goes back to the chat', async () => {
    const { store } = running.services;
    provider.script(
      calls([['hub__subagent', { command: 'Check run run_p.', limits: { maxSteps: 1 } }]]),
      calls([['hub__run_status', { run: 'run_p' }]]),
      says('The helper stopped early.'),
    );
    const { session, turn } = await chat('Check run_p with a helper.');
    const call = await subagentCall(turn);
    expect(resultOf(call)).toMatchObject({ status: 'stopped' });
    // its card says it stopped at its step limit and can be carried on; someone else sees nothing
    const view = await subagentView(store, { run: call.id }, ADMIN, Date.now());
    expect(view).toMatchObject({ working: false, resumable: true, stopped: { kind: 'subagent-steps', value: 1 }, used: { steps: 1 }, parent: session });
    await expect(subagentView(store, { run: call.id }, { id: BO, role: 'member' }, Date.now())).rejects.toThrow(/No such subagent/);
    // the chat list lists it under the chat that started it
    expect((await subagentChats(store, { id: ADA }, session)).map((one) => one.session)).toEqual([view.session]);
    provider.script(says('run_p does not exist.'), says('Update: the helper found run_p does not exist.'));
    // a double click: both carry it on, once
    const [changed, again] = await Promise.all([
      changes.change({ kind: 'subagent-steps', value: 5, for: 'once', run: call.id, carryOn: true }, ADMIN),
      changes.change({ kind: 'subagent-steps', value: 5, for: 'once', run: call.id, carryOn: true }, ADMIN),
    ]);
    expect(changed).toMatchObject({ value: 5, carriedOn: 'resumed' });
    expect(again).toMatchObject({ carriedOn: 'resumed' });
    const resumes = (await store.table('runs').find({ where: { turn, fn: QualifiedName.parse('hub/subagent') }, limit: 10 })).items.filter((one) => JSON.stringify(one.args).includes('"resume"'));
    expect(resumes).toHaveLength(1);
    // the chat's agent reads its answer and follows up in a turn of its own
    await until('the chat to follow up', async () => JSON.stringify((await store.table('sessions').get(session))?.transcript).includes('run_p does not exist.'), 2_000);
    await until('the follow-up turn', async () => (await store.table('turns').find({ where: { session }, limit: 10 })).items.some((one) => one.id !== turn && one.status === 'done'), 2_000);
  });
});

describe('a message sent while the agent works', () => {
  it('joins the turn in progress: the card stays, no note, no new turn, and the answer addresses it', async () => {
    const { store, chat: service, execution } = running.services;
    const policy = PolicyId.parse(mintId('policy'));
    await store.table('policies').insert({
      id: policy, description: 'ask before run_status', subject: { everyone: true }, target: { fn: QualifiedName.parse('hub/run_status') },
      decision: { effect: 'ask', approver: { by: 'turn-user' } }, priority: 5, createdBy: ADA, createdAt: 1,
    });
    try {
      const first = provider.requests.length;
      provider.script(calls([['hub__run_status', { run: 'run_j' }]]), says('run_j does not exist, and yes: I will keep it short.'));
      const session = (await service.sessions.create({ owner: ADA })).id;
      const sent = await service.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'Check run_j.' }], client: CLIENT });
      await until('the approval', async () => (await store.table('approvals').find({ where: { status: 'pending', fn: QualifiedName.parse('hub/run_status') }, limit: 1 })).items.length > 0);
      // the person writes while the call waits for their approval
      const joined = await service.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'And keep it short.' }], client: CLIENT });
      expect(joined.turn).toBe(sent.turn);
      expect(joined.message.joined).toBe(true);
      // the call and its card are still there, waiting
      const approval = (await store.table('approvals').find({ where: { status: 'pending', fn: QualifiedName.parse('hub/run_status') }, limit: 1 })).items[0];
      if (approval === undefined) throw new Error('the approval went away');
      await execution.policies.answer(approval.id, { by: ADA, approve: true, remember: 'once' });
      await until('the turn to settle', async () => (await store.table('turns').get(sent.turn))?.status !== 'running');
      expect((await store.table('turns').get(sent.turn))?.status).toBe('done');
      // one turn, the agent read the new message at its next step, and no note was written
      expect((await store.table('turns').find({ where: { session }, limit: 5 })).items).toHaveLength(1);
      expect(JSON.stringify(provider.requests.at(first + 1)?.messages)).toContain('And keep it short.');
      const answers = (await store.table('messages').find({ where: { session, role: 'assistant' }, order: [['createdAt', 'asc']], limit: 5 })).items;
      expect(JSON.stringify(answers)).not.toContain('carrying on');
      expect(answers.at(-1)?.parts).toContainEqual({ type: 'text', text: 'run_j does not exist, and yes: I will keep it short.' });
      // the answer comes under the joined message, and the joined message counts as answered
      expect((answers.at(-1)?.createdAt ?? 0)).toBeGreaterThanOrEqual(joined.message.createdAt);
      expect(await unansweredMessages(store, session)).toEqual([]);
    } finally {
      await store.table('policies').remove(policy);
    }
  });
});

describe('a subagent opened as a chat', () => {
  it('is talked to while it works: the message joins its turn and it reads it at its next step; its answer still goes back', async () => {
    const { store, chat: service } = running.services;
    const slow = held(calls([['hub__run_status', { run: 'run_t' }]]));
    const first = provider.requests.length;
    provider.script(calls([['hub__subagent', { command: 'Check run run_t.' }]]), slow.reply, says('Wrapped up: run_t does not exist.'), says('The helper says run_t does not exist.'));
    const session = (await service.sessions.create({ owner: ADA })).id;
    const sent = await service.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'Check run_t with a helper.' }], client: CLIENT });
    await until('the subagent to ask its model', () => Promise.resolve(provider.requests.length >= first + 2));
    const call = await subagentCall(sent.turn);
    const agent = (await store.table('runs').find({ where: { parent: call.id, key: SUBAGENT_KEY }, limit: 1 })).items[0];
    if (agent?.session === undefined) throw new Error('no subagent chat');
    // the person writes in its chat while it works
    const told = await service.turns.send({ session: agent.session, author: ADA, parts: [{ type: 'text', text: 'Wrap up after this call.' }], client: CLIENT });
    expect(told.turn).toBe(agent.turn);
    expect(told.message.answerers).toEqual([]);
    slow.release();
    await until('the turn to settle', async () => (await store.table('turns').get(sent.turn))?.status !== 'running');
    // it read the message at its next step, kept working in the same turn, and its answer went back to the chat
    expect(JSON.stringify(provider.requests.at(first + 2)?.messages)).toContain('Wrap up after this call.');
    expect(resultOf(await store.table('runs').get(call.id))).toMatchObject({ status: 'done', answer: 'Wrapped up: run_t does not exist.' });
    expect((await store.table('turns').find({ where: { session: agent.session }, limit: 5 })).items).toHaveLength(1);
  });

  it('is carried on by a message written once it stopped: its last limits, the message as what to do next, its answer back to the chat', async () => {
    const { store, chat: service } = running.services;
    provider.script(calls([['hub__subagent', { command: 'Check run run_m.', limits: { maxSteps: 3, timeout: 90_000 } }]]), says('run_m does not exist.'), says('The helper says run_m does not exist.'));
    const { session, turn } = await chat('Check run_m with a helper.');
    const call = await subagentCall(turn);
    const agent = (await store.table('runs').find({ where: { parent: call.id, key: SUBAGENT_KEY }, limit: 1 })).items[0];
    if (agent?.session === undefined) throw new Error('no subagent chat');
    const limits = (await store.table('sessions').get(agent.session))?.subagent?.limits;
    expect(limits).toMatchObject({ maxSteps: 3, timeout: 90_000 });
    const first = provider.requests.length;
    provider.script(says('run_m2 does not exist either.'), says('Update: the helper says run_m2 does not exist either.'));
    // two sends at once (a double tap): one carries it on, the other is told it already is
    const [one, two] = await Promise.allSettled([
      service.turns.send({ session: agent.session, author: ADA, parts: [{ type: 'text', text: 'Now check run_m2.' }], client: CLIENT }),
      service.turns.send({ session: agent.session, author: ADA, parts: [{ type: 'text', text: 'Now check run_m2.' }], client: CLIENT }),
    ]);
    const sent = one.status === 'fulfilled' ? one.value : two.status === 'fulfilled' ? two.value : undefined;
    if (sent === undefined) throw new Error(`neither send carried it on: ${String(one.status === 'rejected' ? one.reason : '')} | ${String(two.status === 'rejected' ? two.reason : '')}`);
    const refused: unknown = one.status === 'rejected' ? one.reason : two.status === 'rejected' ? two.reason : undefined;
    expect(String(refused)).toMatch(/already carrying on/);
    // a new turn in its own chat, its first message the person's (theirs, not the calling agent's)
    expect(sent.turn).not.toBe(agent.turn);
    expect(sent.message).toMatchObject({ session: agent.session, turn: sent.turn, author: ADA, role: 'user' });
    expect(JSON.stringify(sent.message.parts)).toContain('Now check run_m2.');
    // one carry-on, as Continue makes: a `hub/subagent` call with `resume` under the chat's agent, with its last limits
    const resumes = (await store.table('runs').find({ where: { turn, fn: QualifiedName.parse('hub/subagent') }, limit: 10 })).items.filter((one) => JSON.stringify(one.args).includes('"resume"'));
    expect(resumes).toHaveLength(1);
    expect(resumes[0]?.args).toMatchObject({ command: 'Now check run_m2.', resume: agent.session, limits: { maxSteps: 3, timeout: 90_000 } });
    // the subagent reads it, and its answer goes back to the chat that started it
    await until('the chat to follow up', async () => JSON.stringify((await store.table('sessions').get(session))?.transcript).includes('run_m2 does not exist either.'), 2_000);
    expect(JSON.stringify(provider.requests.at(first)?.messages)).toContain('Now check run_m2.');
    expect(resultOf(await store.table('runs').get(resumes[0]?.id ?? call.id))).toMatchObject({ status: 'done', answer: 'run_m2 does not exist either.', session: agent.session });
    await until('the follow-up turn', async () => (await store.table('turns').find({ where: { session }, limit: 10 })).items.some((one) => one.id !== turn && one.status === 'done'), 2_000);
  });
});

describe('a working subagent\'s progress', () => {
  it('shows its steps, model calls and spend against its limits, and measures its time', () => {
    const limits = { maxSpend: 2, timeout: 600_000, depth: 0 };
    const turn = { createdAt: 1_000, limits: { priority: 'interactive' as const, priorityFrom: { default: 'hub' as const }, turn: { cost: 2, time: 600_000 }, budgets: [] } };
    const shown = subagentProgress({ made: { steps: 11, calls: 14 }, limits, steps: undefined, spent: 0.4211, turn, now: 1_000 + 150_000, doing: 'fs/grep…' });
    expect(shown).toEqual({ fraction: 0.25, message: 'Step 12 · 14 model calls · $0.4211 of $2.00 — fs/grep…' });
    // time it waited for a person doesn't count: the clock paused meanwhile
    expect(subagentProgress({ made: { steps: 11, calls: 14 }, limits, steps: undefined, spent: 0.4211, turn: { ...turn, waited: 75_000 }, now: 1_000 + 150_000, doing: 'fs/grep…' }).fraction).toBe(0.125);
    expect(subagentProgress({ made: { steps: 0, calls: 1 }, limits: { ...limits, maxSteps: 40 }, steps: undefined, spent: 0, turn, now: 1_000, doing: 'thinking' }).message)
      .toBe('Step 1 of 40 · 1 model call · $0 of $2.00 — thinking');
  });
});
