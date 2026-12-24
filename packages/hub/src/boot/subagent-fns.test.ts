/**
 * `hub/subagent` on a hub with every real module (an in-memory database) and a scripted model: the chat hands work to
 * a subagent, which answers in a hidden chat of its own (its command read like any message, with the hub's
 * suggestions and the agent's injected context), keeps to the fns it was given, nests only as far as it may, stops at
 * its spend, time and step limits, is cancelled with its caller, asks the person for approval in the chat it came
 * from, and adds what it spends to its caller's turn and run. Its run hangs under the `hub/subagent` run in the tree.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Chunk } from '@aeye/core';
import { ActorId, BudgetId, LIMIT_ENV_DEFAULTS, LIMITS_DEFAULT, mintId, RunId, SystemName, TurnId, PolicyId, QualifiedName, SubagentResult, SUBAGENT_KEY, type Run, type Session, type SessionId, type Turn } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { treeRuns, buildTree } from '../api/web/runs.ts';
import { memoryLog } from '../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, calls, says } from '../execution/testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';
import { setLimitSettings } from '../execution/limit-settings.ts';
import { partialAnswer } from './subagent-fns.ts';
import { userInfo } from '../api/web/access.ts';
import { fn as declareFn, g, hub as hubContract, manifestOf, system } from '@fnloom/sdk';
import { IDS, SUBAGENT_DEPTH, type Json, type OutcomeWire, type RunSettled } from '@fnloom/core';

const dir = mkdtempSync(join(tmpdir(), 'harness-subagent-'));
let running: RunningHub;
const provider = new ScriptedProvider();
const ADA = ActorId.parse(mintId('actor'));
const CLIENT = { timeZone: 'UTC', locale: 'en', now: 0 };

beforeAll(async () => {
  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => TEST_KEYS.jwtSecret, vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      // a tool stops blocking after a second (when someone is there), and a subagent whose calls all wait on approvals
      // reports back after three
      queueEnv: { ...base.queueEnv, FNLOOM_TOOL_TIMEOUT: 1_000 },
      executionEnv: { ...base.executionEnv, FNLOOM_SUBAGENT_BLOCKED: 3_000 },
      hubEnv: { ...base.hubEnv, FNLOOM_DB_FILE: ':memory:', FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    },
    modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: provider }, models: [TEST_MODEL] }) }),
  });
  await running.services.store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** Wait until `done` says so (polling the store), or fail after a few seconds. */
async function until(what: string, done: () => Promise<boolean>, tries = 600): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Send a message in a new chat of Ada's; resolves once its turn has settled. */
async function chat(text: string): Promise<{ session: SessionId; turn: TurnId }> {
  const { chat: service, store } = running.services;
  const session = (await service.sessions.create({ owner: ADA })).id;
  const sent = await service.turns.send({ session, author: ADA, parts: [{ type: 'text', text }], client: CLIENT });
  await until('the turn to settle', async () => (await store.table('turns').get(sent.turn))?.status !== 'running');
  return { session, turn: sent.turn };
}

/** The `hub/subagent` runs of a turn. */
async function subagentRuns(turn: TurnId): Promise<Run[]> {
  return (await running.services.store.table('runs').find({ where: { turn, fn: QualifiedName.parse('hub/subagent') }, limit: 10 })).items;
}

/** A subagent run's own agent run, its chat and its turn. */
async function childOf(run: Run): Promise<{ agent: Run; session: Session; turn: Turn }> {
  const { store } = running.services;
  const agent = (await store.table('runs').find({ where: { parent: run.id, key: SUBAGENT_KEY }, limit: 1 })).items[0];
  const session = agent?.session === undefined ? undefined : await store.table('sessions').get(agent.session);
  const turn = agent === undefined ? undefined : await store.table('turns').get(agent.turn);
  if (agent === undefined || session === undefined || turn === undefined) throw new Error(`run ${run.id} started no subagent`);
  return { agent, session, turn };
}

/** The tool names a request offered. */
function toolNames(index: number): string[] {
  return (provider.requests.at(index)?.tools ?? []).map((tool) => tool.name);
}

/** A reply that waits until `release` is called (to hold a model call open). */
function held(chunks: Chunk[]): { reply: () => Promise<Chunk[]>; release: () => void } {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return { reply: async () => { await gate; return chunks; }, release };
}

describe('handing work to a subagent', () => {
  it('answers in a hidden chat of its own, reads its command like a message, keeps to its fns, and reports back with its cost', async () => {
    const { store, index, chat: service } = running.services;
    // the index suggests two fns for each message: one the subagent may use, one its list leaves out
    const consider = vi.spyOn(index.suggest, 'consider').mockResolvedValue({
      offered: [
        { kind: 'fn', name: QualifiedName.parse('hub/run_status'), description: 'How a run is going.', score: 0.9 },
        { kind: 'fn', name: QualifiedName.parse('hub/sessions_list'), description: 'Your chats.', score: 0.8 },
      ],
      hidden: [],
    });
    const first = provider.requests.length;
    provider.script(
      calls([['hub__subagent', { command: 'Check how run run_x is going and say so in one line.', fns: ['hub__run_status', 'hub__runs_list'], limits: { maxSteps: 4 } }]]),
      // loading a fn it already has does no harm
      calls([['hub__fns_load', { fns: ['hub/run_status'] }]]),
      calls([['hub__run_status', { run: 'run_x' }]]),
      says('Run run_x does not exist.'),
      says('The subagent found no such run.'),
    );
    try {
      const { session, turn } = await chat('Find out how run run_x is going.');
      expect((await store.table('turns').get(turn))?.status).toBe('done');
      // the chat agent has hub/subagent in its tools from the start
      expect(toolNames(first)).toContain('hub__subagent');
      const [call] = await subagentRuns(turn);
      if (call === undefined) throw new Error('no hub/subagent run');
      const result = SubagentResult.parse(call.outcome?.status === 'done' ? call.outcome.result : undefined);
      const { agent, session: own, turn: ownTurn } = await childOf(call);
      expect(result).toMatchObject({ status: 'done', answer: 'Run run_x does not exist.', run: agent.id, session: own.id, steps: 3, modelCalls: 3 });
      expect(result.calls.map((one) => one.fn)).toEqual(['hub/fns_load', 'hub/run_status']);
      expect(result.limits).toMatchObject({ maxSteps: 4, depth: 0, fns: ['hub/run_status', 'hub/runs_list'] });
      // its chat: hidden, the same person's, under the calling run and turn, with its own settings and fn list
      expect(own).toMatchObject({ owner: ADA, subagentOf: call.id, forkOf: session, subagent: { level: 1, depthLeft: 0, chat: session, fns: [['hub/run_status', 'hub/runs_list']] } });
      expect((await service.sessions.list(ADA, {})).items.map((s) => s.id)).not.toContain(own.id);
      expect(ownTurn).toMatchObject({ parentTurn: turn, status: 'done', root: agent.id });
      expect(agent).toMatchObject({ parent: call.id, status: 'done', kind: 'hub/llm' });
      // its first message: the command, with no suggestion of the fns it already has or of one it may not use
      const message = (await store.table('messages').find({ where: { turn: ownTurn.id, role: 'user' }, limit: 1 })).items[0];
      const parts = JSON.stringify(message?.parts);
      expect(parts).toContain('Check how run run_x is going');
      expect(parts).not.toContain('hub/run_status');
      expect(parts).not.toContain('hub/sessions_list');
      // the subagent's prompt: its command (never the chat's message), its tools within its list, no hub/subagent
      const childRequest = JSON.stringify(provider.requests.at(first + 1)?.messages);
      expect(childRequest).toContain('Check how run run_x is going');
      expect(childRequest).not.toContain('Find out how run run_x is going');
      // the chat agent's own instructions and injected context
      expect(JSON.stringify(provider.requests.at(first + 1)?.messages[0])).toContain('connect accounts or set up services');
      const tools = toolNames(first + 1);
      expect(tools).toContain('hub__fns_search');
      // the fns its caller named are there from its first step
      expect(tools).toEqual(expect.arrayContaining(['hub__run_status', 'hub__runs_list']));
      expect(tools).not.toContain('hub__subagent');
      expect(tools).not.toContain('hub__sessions_list');
      // its spend adds to the calling run and turn
      const parentTurn = await store.table('turns').get(turn);
      const ownCost = (await store.table('turns').get(ownTurn.id))?.cost ?? 0;
      expect(ownCost).toBeCloseTo(0.002 + 0.002 + 0.001, 6);
      expect(parentTurn?.cost ?? 0).toBeCloseTo(0.002 + 0.001 + ownCost, 6);
      expect((await store.table('runs').get(call.id))?.totalCost).toBeCloseTo(agent.totalCost, 6);
      expect(result.cost).toBeCloseTo(agent.totalCost, 6);
      // the calling turn's tree holds the subagent's runs under the hub/subagent run
      const parts2 = await treeRuns(store, turn);
      if (parentTurn === undefined) throw new Error('no turn');
      const tree = buildTree(parentTurn, parts2.runs, parts2.calls);
      const node = tree?.children.find((child) => child.run.fn === 'hub/subagent');
      expect(node?.children.map((child) => child.run.id)).toEqual([agent.id]);
      expect(node?.children[0]?.children.map((child) => child.run.fn)).toEqual(['hub/fns_load', 'hub/run_status']);
      // a call its list leaves out is refused, even when the model names it anyway
      await expect(running.services.execution.runs.start({
        fn: QualifiedName.parse('hub/sessions_list'), args: {}, turn: ownTurn.id, session: own.id, parent: agent.id, key: 'outside', actor: ADA, caller: ADA,
        priority: ownTurn.limits.priority, background: false, handlers: [],
      })).rejects.toThrow(/may use only hub\/run_status, hub\/runs_list/);
      await expect(running.services.execution.runs.start({
        fn: QualifiedName.parse('hub/subagent'), args: { command: 'go deeper' }, turn: ownTurn.id, session: own.id, parent: agent.id, key: 'deeper', actor: ADA, caller: ADA,
        priority: ownTurn.limits.priority, background: false, handlers: [],
      })).rejects.toThrow(/may not start subagents of its own/);
      // undoing the chat's turn undoes what its subagent did too, and its turn with it
      await service.undo.undoTurn(turn, ADA);
      expect((await store.table('turns').get(ownTurn.id))?.status).toBe('undone');
    } finally {
      consider.mockRestore();
    }
  });

  it('nests only as deep as its caller lets it, and the hub caps the chain', async () => {
    const { store } = running.services;
    const first = provider.requests.length;
    provider.script(
      calls([['hub__subagent', { command: 'Ask a helper to say hi, then report what it said.', limits: { depth: 1 } }]]),
      calls([['hub__subagent', { command: 'Say hi.', limits: { depth: 3 } }]]),
      says('hi'),
      says('The helper said hi.'),
      says('Done: the helper said hi.'),
    );
    const { turn } = await chat('Get a helper of a helper to say hi.');
    expect((await store.table('turns').get(turn))?.status).toBe('done');
    const [outer] = await subagentRuns(turn);
    if (outer === undefined) throw new Error('no hub/subagent run');
    const middle = await childOf(outer);
    expect(middle.session.subagent).toMatchObject({ level: 1, depthLeft: 1 });
    // the first subagent may hand work on once
    expect(toolNames(first + 1)).toContain('hub__subagent');
    const [inner] = await subagentRuns(middle.turn.id);
    if (inner === undefined) throw new Error('no nested hub/subagent run');
    const deepest = await childOf(inner);
    // it asked for 3 more levels; its caller had 1 left and the hub's limit is 2: none left
    expect(deepest.session.subagent).toMatchObject({ level: 2, depthLeft: 0, chat: middle.session.subagent?.chat });
    expect(toolNames(first + 2)).not.toContain('hub__subagent');
    expect(SubagentResult.parse(inner.outcome?.status === 'done' ? inner.outcome.result : undefined)).toMatchObject({ status: 'done', answer: 'hi' });
    expect(SubagentResult.parse(outer.outcome?.status === 'done' ? outer.outcome.result : undefined)).toMatchObject({ status: 'done', answer: 'The helper said hi.' });
    // the whole chain's spend reached the chat's turn
    const deepestTurn = await store.table('turns').get(deepest.turn.id);
    expect((await store.table('turns').get(middle.turn.id))?.cost ?? 0).toBeGreaterThan(deepestTurn?.cost ?? 0);
  });

  it('stops at its spend limit, its step limit and its time limit, and says what it had', async () => {
    const { store } = running.services;
    // spend: a cap far under one call's estimate refuses its first model call
    provider.script(
      calls([['hub__subagent', { command: 'Summarize everything.', limits: { maxSpend: 0.000_000_1 } }]]),
      says('It ran out of budget.'),
    );
    const spent = await chat('Summarize everything with a helper.');
    const [poor] = await subagentRuns(spent.turn);
    const poorResult = SubagentResult.parse(poor?.outcome?.status === 'done' ? poor.outcome.result : undefined);
    expect(poorResult).toMatchObject({ status: 'stopped', modelCalls: 0 });
    expect(poorResult.reason).toMatch(/^The subagent "Summarize everything\." stopped: .*budget/);
    const poorAgent = await store.table('runs').get(poorResult.run);
    expect(poorAgent?.outcome?.status === 'failed' ? poorAgent.outcome.error.limit : undefined).toMatchObject({ kind: 'subagent-cost', where: { place: 'subagent' } });
    // steps: one step allowed, and its first step only calls a fn
    provider.script(
      calls([['hub__subagent', { command: 'Check run run_y.', limits: { maxSteps: 1 } }]]),
      calls([['hub__run_status', { run: 'run_y' }]]),
      says('It stopped after one step.'),
    );
    const stepped = await chat('Check run run_y with a helper.');
    const [short] = await subagentRuns(stepped.turn);
    const shortResult = SubagentResult.parse(short?.outcome?.status === 'done' ? short.outcome.result : undefined);
    expect(shortResult).toMatchObject({ status: 'stopped', steps: 1 });
    expect(shortResult.reason).toMatch(/^The subagent "Check run run_y." stopped at its step limit \(1 step\)/);
    expect(shortResult.reason).not.toContain('hub/chat');
    const shortAgent = await store.table('runs').get(shortResult.run);
    expect(shortAgent?.outcome?.status === 'failed' ? shortAgent.outcome.error.limit : undefined).toMatchObject({ kind: 'subagent-steps', value: 1, changeBy: 'person' });
    // time: its model call takes longer than its one second
    const slow = held(says('Too late.'));
    provider.script(
      calls([['hub__subagent', { command: 'Think hard.', limits: { timeout: 1_000 } }]]),
      slow.reply,
      says('It ran out of time.'),
    );
    const timed = chat('Think hard with a helper.');
    await until('the subagent to time out', async () => {
      const turns = (await store.table('turns').find({ where: { status: 'failed' }, limit: 100 })).items;
      return turns.some((one) => one.parentTurn !== undefined && one.limits.turn.time === 1_000);
    });
    slow.release();
    const { turn } = await timed;
    const [late] = await subagentRuns(turn);
    const lateResult = SubagentResult.parse(late?.outcome?.status === 'done' ? late.outcome.result : undefined);
    expect(lateResult).toMatchObject({ status: 'stopped', limits: { timeout: 1_000 } });
    // the error names the subagent, never the agent fn it runs, and holds the limit it hit
    expect(lateResult.reason).toMatch(/^The subagent "Think hard\." ran out of its time limit \(1 s\)/);
    expect(lateResult.reason).not.toContain('hub/chat');
    const lateAgent = await store.table('runs').get(lateResult.run);
    expect(lateAgent?.outcome?.status === 'failed' ? lateAgent.outcome.error.limit : undefined).toMatchObject({ kind: 'subagent-time', value: 1_000, where: { place: 'subagent', run: lateResult.run } });
  });

  it('always gets its first model call under a token limit below its own prompt, and a token refusal names its tokens', async () => {
    const { store } = running.services;
    // 50 tokens is far under its instructions alone: it still answers
    provider.script(
      calls([['hub__subagent', { command: 'Say hi.', limits: { maxTokens: 50 } }]]),
      says('hi'),
      says('It said hi.'),
    );
    const tiny = await chat('Have a helper say hi on a few tokens.');
    const [small] = await subagentRuns(tiny.turn);
    const smallResult = SubagentResult.parse(small?.outcome?.status === 'done' ? small.outcome.result : undefined);
    expect(smallResult).toMatchObject({ status: 'done', answer: 'hi', modelCalls: 1, limits: { maxTokens: 50 } });
    // its first step calls a fn, so its second model call (the whole chat again) goes over: stopped at its tokens
    provider.script(
      calls([['hub__subagent', { command: 'Check run run_t.', limits: { maxTokens: 50 } }]]),
      calls([['hub__run_status', { run: 'run_t' }]]),
      says('It ran out of tokens.'),
    );
    const over = await chat('Check run run_t with a helper on a few tokens.');
    const [tokened] = await subagentRuns(over.turn);
    const tokenResult = SubagentResult.parse(tokened?.outcome?.status === 'done' ? tokened.outcome.result : undefined);
    expect(tokenResult).toMatchObject({ status: 'stopped', modelCalls: 1 });
    expect(tokenResult.reason).toContain('50 tokens');
    const tokenAgent = await store.table('runs').get(tokenResult.run);
    expect(tokenAgent?.outcome?.status === 'failed' ? tokenAgent.outcome.error.limit : undefined)
      .toMatchObject({ kind: 'subagent-tokens', value: 50, unit: 'tokens', from: 'asked', where: { place: 'subagent' } });
  });

  it('has limits of its own: the env vars\' defaults, no ceiling out of the box, and an admin\'s ceiling lowering what is asked, with a note', async () => {
    const { store } = running.services;
    const before = provider.requests.length;
    provider.script(calls([['hub__subagent', { command: 'Say hi.' }]]), says('hi'), says('It said hi.'));
    const plain = await chat('Have a helper say hi.');
    const [first] = await subagentRuns(plain.turn);
    const defaults = SubagentResult.parse(first?.outcome?.status === 'done' ? first.outcome.result : undefined);
    // nothing asked: the env vars' defaults (FNLOOM_SUBAGENT_TIME, FNLOOM_SUBAGENT_COST), said where they come from
    expect(defaults.limits).toMatchObject({ maxSpend: LIMIT_ENV_DEFAULTS.subagent.cost, timeout: LIMIT_ENV_DEFAULTS.subagent.time, from: { time: 'env', cost: 'env' } });
    expect(defaults.limits.maxSteps).toBeUndefined();
    expect(defaults.notes).toBeUndefined();
    // the model read that there is no ceiling
    const told = JSON.stringify(provider.requests.at(before)?.tools?.map((tool) => tool.description));
    expect(told).toContain('By default it gets 30 min, $2.00 and no step limit');
    expect(told).toContain('There is no ceiling');
    // no ceiling by default: a subagent asked for 10 h and $100 gets them
    provider.script(calls([['hub__subagent', { command: 'Say hi.', limits: { maxSpend: 100, timeout: 10 * 3_600_000, maxSteps: 20_000 } }]]), says('hi'), says('It said hi.'));
    const roomy = await chat('Have a helper say hi, with ten hours.');
    const [long] = await subagentRuns(roomy.turn);
    const given = SubagentResult.parse(long?.outcome?.status === 'done' ? long.outcome.result : undefined);
    expect(given.limits).toMatchObject({ maxSpend: 100, timeout: 10 * 3_600_000, maxSteps: 20_000, from: { time: 'asked', cost: 'asked', steps: 'asked' } });
    expect(given.limits.lowered).toBeUndefined();
    expect(given.notes).toBeUndefined();
    // an admin's ceilings (24 h, say): a caller asking for more gets the ceiling, and is told so
    await setLimitSettings(store, { ...LIMITS_DEFAULT, subagent: { defaults: {}, ceilings: { time: 24 * 3_600_000, cost: 1, steps: 300, tokens: 50_000 } } }, ADA, 1);
    try {
      const asked = provider.requests.length;
      provider.script(calls([['hub__subagent', { command: 'Say hi.', limits: { maxSpend: 50, maxSteps: 1_000, timeout: 30 * 3_600_000, maxTokens: 90_000 } }]]), says('hi'), says('It said hi.'));
      const big = await chat('Have a helper say hi, with lots of room.');
      // the model read the ceilings in force
      const request = provider.requests.at(asked);
      const offered = JSON.stringify([request?.messages, request?.tools?.map((tool) => [tool.name, tool.description])]);
      expect(offered).toContain('An admin set these ceilings: 24 h, $1.00, 300 steps, 50,000 tokens; anything else has no ceiling.');
      expect(offered).not.toContain('There is no ceiling');
      const [call] = await subagentRuns(big.turn);
      const result = SubagentResult.parse(call?.outcome?.status === 'done' ? call.outcome.result : undefined);
      expect(result.limits).toMatchObject({
        maxSpend: 1, maxSteps: 300, timeout: 24 * 3_600_000, maxTokens: 50_000, from: { time: 'ceiling', cost: 'ceiling', steps: 'ceiling', tokens: 'ceiling' },
        lowered: [{ limit: 'time', asked: 30 * 3_600_000, ceiling: 24 * 3_600_000 }, { limit: 'cost', asked: 50, ceiling: 1 }, { limit: 'steps', asked: 1_000, ceiling: 300 }, { limit: 'tokens', asked: 90_000, ceiling: 50_000 }],
      });
      expect(result.notes?.join(' ')).toMatch(/timeout 30 h; an admin set the ceiling for subagents to 24 h/);
      expect(result.notes?.join(' ')).toMatch(/maxSpend \$50\.00.*ceiling.*\$1\.00/);
      expect(result.notes?.join(' ')).toMatch(/maxSteps 1,000 steps.*300 steps/);
    } finally {
      await store.table('hubOptions').remove('limits');
    }
  });

  it('spends from its own budget, not what the calling turn\'s cap has left (its spend still adds to the turn)', async () => {
    const { store } = running.services;
    // every turn may make 2 model calls: the chat's own two, and the subagent's three on its own count
    const cap = BudgetId.parse(mintId('budget'));
    await store.table('budgets').insert({ id: cap, target: { scope: 'hub' }, period: 'per-turn', maxCost: 10, maxCalls: 2, onLimit: 'refuse', setBy: ADA });
    try {
      provider.script(
        calls([['hub__subagent', { command: 'Check runs run_a and run_b.' }]]),
        calls([['hub__run_status', { run: 'run_a' }]]),
        calls([['hub__run_status', { run: 'run_b' }]]),
        says('Neither run exists.'),
        says('The helper says neither run exists.'),
      );
      const { turn } = await chat('Check two runs with a helper.');
      expect((await store.table('turns').get(turn))?.status).toBe('done');
      const [call] = await subagentRuns(turn);
      const result = SubagentResult.parse(call?.outcome?.status === 'done' ? call.outcome.result : undefined);
      expect(result).toMatchObject({ status: 'done', modelCalls: 3 });
      expect(result.limits.maxCalls).toBeUndefined();
      if (call === undefined) throw new Error('no hub/subagent run');
      const { turn: own } = await childOf(call);
      expect((await store.table('turns').get(turn))?.cost ?? 0).toBeGreaterThan((await store.table('turns').get(own.id))?.cost ?? 0);
    } finally {
      await store.table('budgets').remove(cap);
    }
  });

  it('outlives its caller\'s turn: it goes on in the background when the turn runs out, and reports back', async () => {
    const { store } = running.services;
    // the chat's turns get two seconds; the subagent its own minute
    const cap = BudgetId.parse(mintId('budget'));
    await store.table('budgets').insert({ id: cap, target: { scope: 'hub' }, period: 'per-turn', maxCost: 10, maxTime: 2_000, onLimit: 'refuse', setBy: ADA });
    const slow = held(says('Found it after a while.'));
    try {
      provider.script(
        calls([['hub__subagent', { command: 'Look for a long time.', limits: { timeout: 60_000 } }]]),
        slow.reply,
        says('The helper found it.'),
      );
      const { session, turn } = await chat('Look with a helper.');
      // the chat's turn ran out of its time; the subagent did not
      expect((await store.table('turns').get(turn))?.status).toBe('failed');
      const [call] = await subagentRuns(turn);
      if (call === undefined) throw new Error('no hub/subagent run');
      expect(call.background).toBe(true);
      expect(call.status).toBe('running');
      slow.release();
      await until('the subagent to answer', async () => (await store.table('runs').get(call.id))?.status === 'done');
      // its answer went back to the chat's agent, in a turn of its own
      await until('the chat to follow up', async () => (await store.table('turns').find({ where: { session }, limit: 10 })).items.some((one) => one.id !== turn && one.status === 'done'));
      expect(JSON.stringify((await store.table('sessions').get(session))?.transcript)).toContain('Found it after a while.');
    } finally {
      slow.release();
      await store.table('budgets').remove(cap);
    }
  });

  it('tells its person in the Inbox when, working on its own, it stops at a limit', async () => {
    const { store, chat: service } = running.services;
    const cap = BudgetId.parse(mintId('budget'));
    await store.table('budgets').insert({ id: cap, target: { scope: 'hub' }, period: 'per-turn', maxCost: 10, maxTime: 1_500, onLimit: 'refuse', setBy: ADA });
    const slow = held(says('Too late.'));
    try {
      provider.script(calls([['hub__subagent', { command: 'Look slowly.', limits: { timeout: 3_000 } }]]), slow.reply, says('Noted.'));
      const { session } = await chat('Look slowly with a helper.');
      await until('the Inbox item', async () => (await service.notifications.list(ADA, {})).items.some((n) => n.title === 'Subagent stopped: subagent time (3 s)'), 1_000);
      const item = (await service.notifications.list(ADA, {})).items.find((n) => n.title === 'Subagent stopped: subagent time (3 s)');
      expect(item).toMatchObject({ link: { session } });
      expect(item?.body).toContain('Open it to continue it with more.');
      // its result went back to the chat, which followed up (so the next test's script starts clean)
      await until('the chat to follow up', async () => (await store.table('turns').find({ where: { session, status: 'done' }, limit: 5 })).items.length > 0, 1_000);
    } finally {
      slow.release();
      await store.table('budgets').remove(cap);
    }
  });

  it('is cancelled with its caller: its agent and its turn stop too', async () => {
    const { store, chat: service, execution } = running.services;
    const slow = held(says('Never read.'));
    const asked = provider.requests.length;
    provider.script(calls([['hub__subagent', { command: 'Wait for a long time.' }]]), slow.reply);
    const session = (await service.sessions.create({ owner: ADA })).id;
    const sent = await service.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'Start a slow helper.' }], client: CLIENT });
    await until('the subagent to start', async () => (await subagentRuns(sent.turn)).some((run) => run.status === 'running'));
    const [call] = await subagentRuns(sent.turn);
    if (call === undefined) throw new Error('no hub/subagent run');
    // its model call is under way (held open) when the chat is cancelled
    await until('the subagent to ask its model', () => Promise.resolve(provider.requests.length >= asked + 2));
    const { agent } = await childOf(call);
    const root = (await store.table('turns').get(sent.turn))?.root;
    if (root === undefined) throw new Error('no root run');
    expect((await execution.runs.cancel(root, ADA)).accepted).toBe(true);
    await until('the subagent to be cancelled', async () => (await store.table('runs').get(agent.id))?.status === 'cancelled');
    slow.release();
    expect((await store.table('runs').get(call.id))?.status).toBe('cancelled');
    expect((await store.table('turns').get(agent.turn))?.status).toBe('cancelled');
  });

  it('asks the person in the chat it came from when one of its calls needs approval', async () => {
    const { store, execution, bus } = running.services;
    const policy = PolicyId.parse(mintId('policy'));
    await store.table('policies').insert({
      id: policy, description: 'ask before run_status', subject: { everyone: true }, target: { fn: QualifiedName.parse('hub/run_status') },
      decision: { effect: 'ask', approver: { by: 'turn-user' } }, priority: 5, createdBy: ADA, createdAt: 1,
    });
    const published: Array<{ session?: SessionId | undefined; also?: SessionId | undefined; fn: string }> = [];
    const off = bus.subscribe('approval', ({ approval, session, also }) => { published.push({ session, also, fn: approval.fn }); });
    try {
      provider.script(
        calls([['hub__subagent', { command: 'Check run run_z.', fns: ['hub__run_status'] }]]),
        calls([['hub__fns_load', { fns: ['hub/run_status'] }]]),
        calls([['hub__run_status', { run: 'run_z' }]]),
        says('Checked run_z.'),
        says('The helper checked it.'),
      );
      const session = (await running.services.chat.sessions.create({ owner: ADA })).id;
      const sent = await running.services.chat.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'Check run_z with a helper.' }], client: CLIENT });
      await until('the approval', async () => (await store.table('approvals').find({ where: { status: 'pending', fn: QualifiedName.parse('hub/run_status') }, limit: 1 })).items.length > 0);
      const approval = (await store.table('approvals').find({ where: { status: 'pending', fn: QualifiedName.parse('hub/run_status') }, limit: 1 })).items[0];
      if (approval === undefined) throw new Error('no approval');
      // it waits for the chat's person, and is shown in the chat (not the subagent's hidden one)
      expect(approval.approver).toEqual({ by: 'turn-user' });
      const asking = await store.table('runs').get(approval.run);
      expect(asking?.session).not.toBe(session);
      // shown in the chat that started it, and in the subagent's own chat when that is open
      expect(published).toContainEqual({ session, also: asking?.session, fn: 'hub/run_status' });
      await execution.policies.answer(approval.id, { by: ADA, approve: true, remember: 'once' });
      await until('the turn to settle', async () => (await store.table('turns').get(sent.turn))?.status !== 'running');
      const [call] = await subagentRuns(sent.turn);
      expect(SubagentResult.parse(call?.outcome?.status === 'done' ? call.outcome.result : undefined)).toMatchObject({ status: 'done', answer: 'Checked run_z.' });
    } finally {
      off();
      await store.table('policies').remove(policy);
    }
  });

  /** Ask the person before every hub/run_status call, for the length of `body`; the asks left are denied after. */
  async function askingForRunStatus(body: () => Promise<void>): Promise<void> {
    const { store, execution } = running.services;
    const policy = PolicyId.parse(mintId('policy'));
    await store.table('policies').insert({
      id: policy, description: 'ask before run_status', subject: { everyone: true }, target: { fn: QualifiedName.parse('hub/run_status') },
      decision: { effect: 'ask', approver: { by: 'turn-user' } }, priority: 5, createdBy: ADA, createdAt: 1,
    });
    try {
      await body();
    } finally {
      for (const left of (await store.table('approvals').find({ where: { status: 'pending' }, limit: 50 })).items) {
        await execution.policies.answer(left.id, { by: ADA, approve: false, remember: 'once' }).catch(() => undefined);
      }
      await store.table('policies').remove(policy);
    }
  }

  it('is told before its time runs out, stops waiting on its calls, and answers with what it has', async () => {
    await askingForRunStatus(async () => {
      const first = provider.requests.length;
      provider.script(
        calls([['hub__subagent', { command: 'Check run run_w.', fns: ['hub__run_status'], limits: { timeout: 2_500 } }]]),
        calls([['hub__fns_load', { fns: ['hub/run_status'] }]]),
        calls([['hub__run_status', { run: 'run_w' }]]),
        says('So far: run_w could not be checked; it needs approval.'),
        says('The helper could not check run_w yet.'),
      );
      const { turn } = await chat('Check run_w with a helper.');
      const [call] = await subagentRuns(turn);
      const result = SubagentResult.parse(call?.outcome?.status === 'done' ? call.outcome.result : undefined);
      expect(result).toMatchObject({ status: 'done', answer: 'So far: run_w could not be checked; it needs approval.' });
      // its last step read that its time was nearly up, and that its call still waits for the person
      const last = JSON.stringify(provider.requests.at(first + 3)?.messages);
      expect(last).toContain('<limit_warning>');
      expect(last).toContain('Stop calling fns now');
      expect(last).toContain('still waiting for the person');
      // its first message told it how it works and what its limits are
      expect(JSON.stringify(provider.requests.at(first + 1)?.messages)).toContain('<subagent_brief>');
    });
  });

  it('reports back when its calls are stuck waiting for approval, instead of waiting out its limit', async () => {
    await askingForRunStatus(async () => {
      const { store } = running.services;
      const first = provider.requests.length;
      provider.script(
        calls([['hub__subagent', { command: 'Check run run_v.', fns: ['hub__run_status'], limits: { timeout: 600_000 } }]]),
        calls([['hub__fns_load', { fns: ['hub/run_status'] }]]),
        calls([['hub__run_status', { run: 'run_v' }]]),
        says('Blocked: checking run_v needs the person\'s approval of hub/run_status.'),
        says('The helper needs your approval to check run_v.'),
      );
      const started = Date.now();
      const { turn } = await chat('Check run_v with a helper.');
      // it came back within seconds, not its ten minutes
      expect(Date.now() - started).toBeLessThan(30_000);
      const [call] = await subagentRuns(turn);
      const result = SubagentResult.parse(call?.outcome?.status === 'done' ? call.outcome.result : undefined);
      expect(result.answer).toMatch(/^Blocked/);
      // and says which call never ended
      expect(result.calls.find((one) => one.fn === 'hub/run_status')).toMatchObject({ count: 1, failed: 0, open: 1 });
      expect(JSON.stringify(provider.requests.at(first + 3)?.messages)).toContain('still waiting for the person');
      expect(JSON.stringify(provider.requests.at(first + 3)?.messages)).not.toContain('<limit_warning>');
      // the card stays for the person
      expect((await store.table('approvals').find({ where: { status: 'pending', fn: QualifiedName.parse('hub/run_status') }, limit: 5 })).items.length).toBeGreaterThan(0);
    });
  });

  it('never gives back an empty answer: one that stopped before writing gives what its calls found', () => {
    const run = (fn: string, result: string): Run => ({
      id: RunId.parse('run_r'), fn: QualifiedName.parse(fn), fnVersion: '1', kind: 'native', system: SystemName.parse('fs'), root: RunId.parse('run_r'), turn: TurnId.parse('trn_t'), key: 'k',
      actor: ADA, caller: ADA, args: { path: 'a.txt' }, status: 'done', allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: 'interactive',
      background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 1, outcome: { status: 'done', result },
    });
    const answer = partialAnswer([run('fs/grep', 'a.txt:3: PAYMENT_KEY'), run('fs/read', 'x'.repeat(5_000))], [{ fn: 'fs/grep', count: 1, failed: 0 }, { fn: 'fs/read', count: 2, failed: 1 }]);
    expect(answer).toContain('It stopped before it wrote an answer. It had called fs/grep, fs/read ×2 (1 failed).');
    expect(answer).toContain('a.txt:3: PAYMENT_KEY');
    expect(answer).toContain('… (cut)');
    expect(partialAnswer([], [])).toMatch(/found nothing yet/);
  });

  it('is a hub fn like any other: in the catalog with its signature, and a policy can refuse it', async () => {
    const { store, catalog } = running.services;
    const fn = await catalog.fn(QualifiedName.parse('hub/subagent'));
    expect(fn).toMatchObject({ decl: { kind: 'native', effects: { mode: 'read' }, operations: { cancel: true } } });
    expect(fn?.decl.examples?.length).toBeGreaterThan(0);
    const policy = PolicyId.parse(mintId('policy'));
    await store.table('policies').insert({
      id: policy, description: 'no subagents', subject: { everyone: true }, target: { fn: QualifiedName.parse('hub/subagent') },
      decision: { effect: 'deny', reason: 'subagents are off here' }, priority: 5, createdBy: ADA, createdAt: 1,
    });
    try {
      provider.script(calls([['hub__subagent', { command: 'Do it.' }]]), says('Not allowed, so I did it myself.'));
      const { turn } = await chat('Use a helper.');
      const [call] = await subagentRuns(turn);
      expect(call?.status).toBe('failed');
      expect(JSON.stringify(call?.outcome)).toContain('subagents are off here');
      expect(await store.table('runs').count({ parent: call?.id ?? 'none', key: SUBAGENT_KEY })).toBe(0);
    } finally {
      await store.table('policies').remove(policy);
    }
  });

  it('refuses an exact fn name that names no fn, as input the model can fix', async () => {
    provider.script(calls([['hub__subagent', { command: 'Read it.', fns: ['nowhere__read'] }]]), says('I could not.'));
    const { turn } = await chat('Read it with a helper.');
    const [call] = await subagentRuns(turn);
    expect(call?.status).toBe('invalid-input');
    expect(JSON.stringify(call?.outcome)).toContain('no fn nowhere/read');
  });
});

describe('hub/subagent refusing to start', () => {
  /** A chat of Ada's (a subagent's when `subagent` is given), and a turn in it. */
  async function turnIn(subagent?: { level: number; depthLeft: number }): Promise<{ session: SessionId; turn: TurnId }> {
    const { store, execution, clock } = running.services;
    const admin = await store.table('actors').get(ADA);
    if (admin?.kind !== 'user') throw new Error('no Ada');
    const session = IDS.session.parse(mintId('session'));
    await store.table('sessions').insert({
      id: session, title: 'Helper', owner: ADA, agent: QualifiedName.parse('hub/chat'), participants: [{ actor: ADA, role: 'owner', notify: 'all', joinedAt: 0 }],
      systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 0, updatedAt: 0, archived: false,
      ...(subagent === undefined ? {} : { subagent: { run: RunId.parse(mintId('run')), turn: TurnId.parse(mintId('turn')), chat: session, ...subagent, limits: { maxSpend: 1, timeout: 60_000, depth: subagent.depthLeft } } }),
    });
    const user = await userInfo(running.services, admin);
    const turn = TurnId.parse(mintId('turn'));
    const limits = await execution.limits.resolve({ user, turn });
    const now = clock();
    await store.table('turns').insert({ id: turn, session, actor: ADA, user, time: { now, timeZone: user.timeZone, local: '' }, status: 'running', limits, cost: 0, errors: { max: 1 }, createdAt: now });
    return { session, turn };
  }

  /** Run hub/subagent in a turn (under `parent` when given), and how it settled. */
  async function subagent(args: Json, at: { session: SessionId; turn: TurnId }, parent?: RunId): Promise<RunSettled> {
    const { execution } = running.services;
    const started = await execution.runs.start({
      fn: QualifiedName.parse('hub/subagent'), args, turn: at.turn, session: at.session, key: mintId('run'), actor: ADA, caller: ADA, priority: 'interactive', background: false, handlers: [],
      ...(parent === undefined ? {} : { parent }),
    });
    return started.settled;
  }

  const codeOf = (settled: RunSettled | OutcomeWire): string | undefined => (settled.status === 'failed' ? settled.error.code : undefined);

  it('from a subagent its caller let start none, and past the hub\'s depth', async () => {
    const none = await subagent({ command: 'Help.' }, await turnIn({ level: 1, depthLeft: 0 }));
    expect(codeOf(none)).toBe(SUBAGENT_DEPTH);
    expect(none.status === 'failed' ? none.error.message : '').toContain('did not let you start subagents');
    const deep = await subagent({ command: 'Help.' }, await turnIn({ level: 2, depthLeft: 3 }));
    expect(codeOf(deep)).toBe(SUBAGENT_DEPTH);
    expect(deep.status === 'failed' ? deep.error.message : '').toContain('the hub\'s limit');
  });

  it('with a model the hub doesn\'t have, as input the model can fix', async () => {
    const settled = await subagent({ command: 'Help.', limits: { model: 'nowhere-model' } }, await turnIn());
    expect(codeOf(settled)).toBe('invalid-input');
    expect(JSON.stringify(settled)).toContain('no model or model category nowhere-model');
  });

  it('to carry on a chat that is no stopped subagent of the person\'s', async () => {
    const at = await turnIn();
    const settled = await subagent({ command: 'Go on.', resume: at.session }, at);
    expect(codeOf(settled)).toBe('invalid-input');
    expect(JSON.stringify(settled)).toContain('no subagent');
  });

  it('keeps to the fns a system fn that called it may call', async () => {
    const { store } = running.services;
    const at = await turnIn();
    // a system's fn that calls hub/subagent, and may call nothing else
    const notes = system('notes', { description: 'Notes.' }).with({ fns: { jot: declareFn({ description: 'Jot a note.', args: g.obj({}), returns: g.text(), deps: { subagent: hubContract.fns.subagent } }) } });
    await running.services.catalog.importManifest(await manifestOf(notes, { version: '1' }));
    const parent = RunId.parse(mintId('run'));
    await store.table('runs').insert({
      id: parent, fn: QualifiedName.parse('notes/jot'), fnVersion: 'v1', kind: 'native', system: SystemName.parse('notes'), root: parent, turn: at.turn, key: 'k', actor: ADA, caller: ADA, args: {}, status: 'running',
      allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: 'interactive', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 0,
    });
    provider.script(says('I did it myself.'));
    const settled = await subagent({ command: 'Help.' }, at, parent);
    expect(settled.status).toBe('done');
    const { agent, session } = await childOf((await subagentRuns(at.turn))[0] ?? (() => { throw new Error('no run'); })());
    // the subagent's chat is held to the system fn's deps
    expect(session.subagent?.fns).toEqual([['hub/subagent']]);
    expect(agent.parent).toBeDefined();
  });

  it('may use the fns a system fn\'s caller handed it, never more than that caller', async () => {
    const { store } = running.services;
    const at = await turnIn();
    // a system's fn that passes on the fns its caller names, and another of its fns that calls it
    const pass = declareFn({ description: 'Do each.', args: g.obj({ fns: g.optional(g.list(g.text())) }), returns: g.text(), passesFns: 'fns', deps: { subagent: hubContract.fns.subagent } });
    const each = system('each', { description: 'Each.' }).with({ fns: { pass } });
    await running.services.catalog.importManifest(await manifestOf(each, { version: '1' }));
    const over = system('over', { description: 'Over.' }).with({ fns: { all: declareFn({ description: 'Do all.', args: g.obj({}), returns: g.text(), deps: { pass: each.fns.pass, status: hubContract.fns.run_status } }) } });
    await running.services.catalog.importManifest(await manifestOf(over, { version: '1' }));
    const run = async (fn: string, args: Json, parent?: RunId): Promise<RunId> => {
      const id = RunId.parse(mintId('run'));
      await store.table('runs').insert({
        id, fn: QualifiedName.parse(fn), fnVersion: 'v1', kind: 'native', system: SystemName.parse(fn.split('/')[0]), root: parent ?? id, ...(parent === undefined ? {} : { parent }), turn: at.turn, key: 'k', actor: ADA, caller: ADA, args, status: 'running',
        allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: 'interactive', background: false, attempt: 1, errors: [], stateChanges: [], createdAt: 0,
      });
      return id;
    };
    const listsOf = async (parent: RunId): Promise<unknown> => {
      provider.script(says('Done.'));
      const fns = ['hub/run_status', 'hub/runs_list'];
      const settled = await subagent({ command: 'Help.', fns }, at, parent);
      expect(settled.status).toBe('done');
      const mine = (await subagentRuns(at.turn)).find((one) => one.parent === parent);
      return mine === undefined ? undefined : (await childOf(mine)).session.subagent?.fns;
    };
    const asked = ['hub/run_status', 'hub/runs_list'];
    const handed = { fns: ['hub__run_status', 'hub/runs_list'] };
    // from the chat: what it was handed, as the model spells it or not
    expect(await listsOf(await run('each/pass', handed))).toEqual([['hub/subagent', ...asked], asked]);
    // handed nothing: its deps alone
    expect(await listsOf(await run('each/pass', {}))).toEqual([['hub/subagent'], asked]);
    // under a fn that may call only its own deps, those count too
    expect(await listsOf(await run('each/pass', handed, await run('over/all', {})))).toEqual([['hub/subagent', ...asked], ['each/pass', 'hub/run_status'], asked]);
  });

  it('runs on a model category the hub has', async () => {
    const { store } = running.services;
    await store.table('modelCategories').put({ id: mintId('modelCategory'), name: 'helpers', description: 'Helpers.', models: [TEST_MODEL.id] });
    const at = await turnIn();
    provider.script(says('Done by a helper.'));
    const settled = await subagent({ command: 'Help.', limits: { model: 'helpers' } }, at);
    expect(settled).toMatchObject({ status: 'done' });
    const [call] = await subagentRuns(at.turn);
    if (call === undefined) throw new Error('no run');
    const { session } = await childOf(call);
    expect(session.subagent?.limits.model).toBe('helpers');
  });
});
