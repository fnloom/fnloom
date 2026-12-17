/**
 * Planning is first class for the chat agent (2026-12-17: asked to plan a new system, the chat model found
 * `hub/plan_agent`, was refused it as "not for the model" and told the person it couldn't plan and wouldn't guess at
 * menu steps). On a hub with every real module, a scripted model and the planning roles set:
 * - the chat model's first request explains planning (the hub's Planning item: what a plan is, the plan card's Open
 *   button, researching with hub/ctx_plan_research, approving) and has hub/ctx_plan in its tools from the start;
 * - hub/fns_search finds the plan fns for "plan agent" and "plan", and never the plan agent itself or a chat agent;
 * - loading the plan agent by name is refused with what to call instead.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, FnSearchPage, Json, mintId, QualifiedName, type TurnId, type UserView } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openPersonTurn } from '../api/web/access.ts';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { calls, SCRIPTED_AS, ScriptedProvider, TEST_MODEL, says } from '../execution/testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-chat-planning-'));
let running: RunningHub;
const provider = new ScriptedProvider();
const ADA = ActorId.parse(mintId('actor'));
const WHO: UserView = { id: ADA, kind: 'user', name: 'Ada', email: 'ada@example.com', role: 'admin', timeZone: 'UTC' };
const CLIENT = { timeZone: 'UTC', locale: 'en', now: 0 };
const PLAN = QualifiedName.parse('hub/ctx_plan');
/** The fns only the hub runs: the plan agent and its own tools. */
const INTERNAL = ['hub/plan_agent', 'hub/plan_read', 'hub/plan_questions', 'hub/plan_annotate', 'hub/plan_stage', 'hub/plan_unstage'];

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
  await running.services.store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  // planning needs the plan and decision models, research the plan agent's
  const { roles } = running.services.models;
  await roles.set({ role: 'plan', model: { model: TEST_MODEL.id } }, ADA);
  await roles.set({ role: 'decide', model: { model: TEST_MODEL.id }, threshold: 0.5 }, ADA);
  await roles.set({ role: 'plan_agent', model: { model: TEST_MODEL.id } }, ADA);
  await vi.waitFor(async () => { expect((await running.services.catalog.fn(PLAN))?.available).toBe(true); }, { timeout: 10_000, interval: 50 });
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** A hub fn run as Ada outside a chat, its result (or its outcome when it didn't finish). */
async function run(fn: string, args: Record<string, unknown>): Promise<unknown> {
  const { execution } = running.services;
  const turn = await openPersonTurn(running.services, WHO);
  const started = await execution.runs.start({ fn: QualifiedName.parse(fn), args: Json.parse(args), turn: turn.id, key: 'test', actor: ADA, caller: ADA, priority: turn.priority, background: false, handlers: [] });
  const settled = await started.settled;
  await turn.finish(settled.status === 'done');
  const outcome = (await execution.runs.get(started.run))?.outcome;
  return outcome?.status === 'done' ? outcome.result : outcome;
}

/** The fns `hub/fns_search` finds for some words, as the model would get them. */
async function found(text: string): Promise<string[]> {
  return FnSearchPage.parse(await run('hub/fns_search', { text, limit: 20 })).items.map((hit) => hit.name);
}

async function until(what: string, done: () => Promise<boolean>, tries = 1_000): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('planning in the chat', () => {
  it('is explained in the chat model\'s first request, with hub/ctx_plan already in its tools', async () => {
    const { chat, store } = running.services;
    const session = (await chat.sessions.create({ owner: ADA, title: 'A new system' })).id;
    const before = provider.requests.length;
    provider.script(says('Let us plan it.'));
    const sent = await chat.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'Let\'s plan a new system together.' }], client: CLIENT });
    const turnOf = async (turn: TurnId) => store.table('turns').get(turn);
    await until('the answer', async () => (await turnOf(sent.turn))?.status !== 'running');
    const request = provider.requests[before];
    const prompt = JSON.stringify(request?.messages);
    // the hub's Planning item, in the fixed part of the prompt
    expect(prompt).toContain('## Planning');
    expect(prompt).toContain('When the person wants to plan, think through or design something');
    // fn names in the prompt are spelled as the model's tools name them (`hub__ctx_plan`)
    expect(prompt).toContain('make a plan with hub__ctx_plan: it is in your tools');
    expect(prompt).toContain('tell them to press Open on the plan\'s card');
    expect(prompt).toContain('hub__ctx_plan_research starts the hub\'s plan agent');
    expect(prompt).toContain('hub__ctx_plan_approve');
    // the plan agent is never named as something to call
    expect(prompt).not.toContain('plan_agent');
    const tools = (request?.tools ?? []).map((tool) => tool.name);
    expect(tools.some((name) => name.endsWith('ctx_plan'))).toBe(true);
    expect(tools.some((name) => name.includes('plan_agent'))).toBe(false);
  });

  it('is found by hub/fns_search for "plan agent" and "plan", never the plan agent itself or a chat agent', async () => {
    // the indexer catches up in the background
    await vi.waitFor(async () => { expect(await found('plan')).toContain('hub/ctx_plan'); }, { timeout: 15_000, interval: 100 });
    for (const text of ['plan agent', 'plan', 'research a plan', 'chat agent']) {
      const names = await found(text);
      expect(names, text).not.toContain('hub/plan_agent');
      expect(names, text).not.toContain('hub/chat');
      expect(names, text).not.toContain('hub/chat_small');
      // the plan agent's own tools are its alone (the admin's hub/plan_agent_get and _set are fns like any other)
      expect(names.filter((name) => INTERNAL.includes(name)), text).toEqual([]);
    }
    expect(await found('plan agent')).toContain('hub/ctx_plan_research');
    const plan = await found('plan');
    expect(plan).toContain('hub/ctx_plan');
    expect(plan).toContain('hub/ctx_plan_research');
  });

  it('refuses to load the plan agent by name, saying to call hub/ctx_plan_research instead', async () => {
    const { chat, store } = running.services;
    const session = (await chat.sessions.create({ owner: ADA, title: 'Loading' })).id;
    const before = provider.requests.length;
    provider.script(calls([['hub__fns_load', { fns: ['hub/plan_agent', 'hub/chat'] }]]), says('I will research it with hub/ctx_plan_research.'));
    const sent = await chat.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'Run the plan agent on my plan.' }], client: CLIENT });
    await until('the answer', async () => (await store.table('turns').get(sent.turn))?.status !== 'running');
    const result = JSON.stringify(provider.requests[before + 1]?.messages);
    expect(result).toContain('<refused_fns>');
    expect(result).toContain('hub__plan_agent is an agent the hub runs itself, never a fn you call');
    // fn names in a result are spelled as the model's tools name them
    expect(result).toContain('to research a plan, call hub__ctx_plan_research');
    expect(result).toContain('hub__chat is an agent the hub runs itself');
  });

  it('leaves the plan agent and the chat agents out of the hub\'s API index', async () => {
    const group = await running.services.store.table('context').get(QualifiedName.parse('hub/api.context'));
    expect(group?.decl.content).toContain('`hub/ctx_plan_research`');
    expect(group?.decl.content).not.toContain('`hub/plan_agent`');
    expect(group?.decl.content).not.toContain('`hub/plan_read`');
    const chats = await running.services.store.table('context').get(QualifiedName.parse('hub/api.chat'));
    expect(chats?.decl.content).toContain('`hub/subagent`');
    expect(chats?.decl.content).not.toContain('`hub/chat`');
  });
});
