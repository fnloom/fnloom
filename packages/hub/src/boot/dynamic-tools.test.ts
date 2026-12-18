/**
 * Dynamic tool calling (aeye's `resolveTool`, 2026-12-18): on a hub with every real module and a scripted model, the
 * chat model calls a fn by its full name that is not in its tools and was never loaded. The hub checks it exactly as
 * `hub/fns_load` would (`calledFnResolver`), loads it into the chat and runs the call on the normal run path; a fn the
 * model may not have (an agent the hub runs itself) runs nothing, and the model is told what to call instead.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, mintId, QualifiedName, type TurnId, type UserView } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { calls, SCRIPTED_AS, ScriptedProvider, TEST_MODEL, says } from '../execution/testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-dynamic-tools-'));
let running: RunningHub;
const provider = new ScriptedProvider();
const ADA = ActorId.parse(mintId('actor'));
const WHO: UserView = { id: ADA, kind: 'user', name: 'Ada', email: 'ada@example.com', role: 'admin', timeZone: 'UTC' };
const CLIENT = { timeZone: 'UTC', locale: 'en', now: 0 };
const PLAN = QualifiedName.parse('hub/plan');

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
  await running.services.store.table('actors').insert({ id: ADA, kind: 'user', name: WHO.name, about: '', email: WHO.email, role: 'admin', createdAt: 1, disabled: false });
  // the plan agent's role, so hub/plan_agent is available (and refused only as not for the model)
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

async function until(what: string, done: () => Promise<boolean>, tries = 1_000): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Send a message in a new chat and wait for its turn to end; the chat's id and the index of its first request. */
async function chatted(text: string): Promise<{ session: string; before: number; turn: TurnId }> {
  const { chat, store } = running.services;
  const session = (await chat.sessions.create({ owner: ADA, title: 'Calling by name' })).id;
  const before = provider.requests.length;
  const sent = await chat.turns.send({ session, author: ADA, parts: [{ type: 'text', text }], client: CLIENT });
  await until('the answer', async () => (await store.table('turns').get(sent.turn))?.status !== 'running');
  return { session, before, turn: sent.turn };
}

/** The tool names a request sent. */
const toolsOf = (index: number): string[] => (provider.requests[index]?.tools ?? []).map((tool) => tool.name);

/** The tool replies a request carried, as text. */
const repliesOf = (index: number): string => JSON.stringify(provider.requests[index]?.messages.filter((message) => message.role === 'tool'));

describe('calling a fn by its name without loading it', () => {
  it('runs a fn the model never loaded, as a loaded fn\'s call runs, and adds it to the chat\'s tools', async () => {
    provider.script(calls([['hub__fns_get', { fn: 'hub/plan' }]]), says('hub/plan makes a plan.'));
    const { session, before } = await chatted('What does the plan fn do?');
    // it wasn't among the first step's tools
    expect(toolsOf(before)).not.toContain('hub__fns_get');
    const { store } = running.services;
    const ran = (await store.table('runs').find({ where: { fn: 'hub/fns_get', session }, limit: 1 })).items[0];
    expect(ran).toMatchObject({ status: 'done', outcome: { status: 'done', result: { fn: 'hub/plan', available: true } } });
    expect(repliesOf(before + 1)).toContain('hub__plan');
    expect(toolsOf(before + 1)).toContain('hub__fns_get');
    expect((await store.table('sessions').get(session))?.tools).toContain('hub/fns_get');
  });

  it('refuses a fn the model may not have, running nothing and saying what to call instead', async () => {
    provider.script(calls([['hub__plan_agent', { plan: 'pln_x' }]]), says('I will research it with hub/plan_research.'));
    const { session, before } = await chatted('Run the plan agent on my plan.');
    const { store } = running.services;
    const refused = (await store.table('runs').find({ where: { fn: 'hub/plan_agent', session }, limit: 1 })).items[0];
    expect(refused).toMatchObject({ status: 'invalid-input' });
    expect(repliesOf(before + 1)).toContain('is an agent the hub runs itself, never a fn you call');
    expect(repliesOf(before + 1)).toContain('hub__plan_research');
    expect(toolsOf(before + 1)).not.toContain('hub__plan_agent');
    expect((await store.table('sessions').get(session))?.tools ?? []).not.toContain('hub/plan_agent');
  });
});
