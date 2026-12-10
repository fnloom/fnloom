/**
 * "Show people which model a chat uses" (`chat/model-visibility.ts`), on a hub with every real module (an in-memory
 * database) and a scripted model: a chat's turn with a subagent names its models everywhere for an admin and, by
 * default, for its owner; once the hub shows models to admins only (or hides them from a group the owner is in), every
 * read that would name a model gives the owner blank names: the chat's model, an answer's models, the turn's tree, an
 * LLM call, the run's model calls, its transcript, a search of model calls, and the subagent's card.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, HIDDEN_MODEL, mintId, QualifiedName, SUBAGENT_KEY, type ModelVisibility, type SessionId, type TurnId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, calls, says } from '../execution/testing.ts';
import { hubReads } from '../api/reads.ts';
import { runTranscript } from '../api/web/llm-fns.ts';
import { agentModelOf } from '../api/web/model-visibility.ts';
import { answerModels, chatModel, ModelNames, readModelVisibility, seesModels, setModelVisibility } from '../chat/model-visibility.ts';
import { subagentView } from '../chat/subagent-views.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-model-visibility-'));
let running: RunningHub;
const provider = new ScriptedProvider();
const ADA = ActorId.parse(mintId('actor'));
const BO = ActorId.parse(mintId('actor'));
const TEAM = ActorId.parse(mintId('actor'));
const CLIENT = { timeZone: 'UTC', locale: 'en', now: 0 };
const ADMIN = { id: ADA, role: 'admin' as const };
/** The model a chat uses when nothing chose one: OpenRouter's router, which says which model answered. */
const AUTO = 'openrouter/auto';
/** The model OpenRouter's router picked for the agent's answer. */
const ROUTED = 'nvidia/nemotron-test:free';
const MEMBER = { id: BO, role: 'member' as const };
let session: SessionId;
let turn: TurnId;

async function until(what: string, done: () => Promise<boolean>, tries = 1_000): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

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
  const { store, chat } = running.services;
  await store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  await store.table('actors').insert({ id: BO, kind: 'user', name: 'Bo', about: '', email: 'bo@example.com', role: 'member', createdAt: 1, disabled: false });
  await store.table('actors').insert({ id: TEAM, kind: 'group', name: 'Team', about: '', createdAt: 1, disabled: false });
  await store.table('memberships').insert({ group: TEAM, user: BO, addedBy: ADA, addedAt: 1 });
  // Bo's chat: the agent hands a piece to a subagent, which answers; then the agent answers
  provider.script(calls([['hub__subagent', { command: 'Look it up.' }]]), says('Found it.'), says('Here it is.').map((chunk) => ({ ...chunk, model: ROUTED })));
  session = (await chat.sessions.create({ owner: BO })).id;
  turn = (await chat.turns.send({ session, author: BO, parts: [{ type: 'text', text: 'Find it with a helper.' }], client: CLIENT })).turn;
  await until('the turn to settle', async () => (await store.table('turns').get(turn))?.status !== 'running');
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** Set who sees model names. */
async function show(value: ModelVisibility): Promise<void> {
  await setModelVisibility(running.services.store, value, ADA, Date.now());
}

/** Every surface's model names for one person. */
async function namesFor(viewer: { id: ActorId; role: 'admin' | 'member' }) {
  const hub = running.services;
  const { store } = hub;
  const reads = hubReads(hub);
  const names = await ModelNames.for(store, viewer);
  const record = await store.table('sessions').get(session);
  if (record === undefined) throw new Error('no chat');
  const answer = (await store.table('messages').find({ where: { session, role: 'assistant' }, limit: 1 })).items[0];
  if (answer === undefined) throw new Error('no answer');
  const tree = await reads.run_tree({ turn }, viewer);
  const agentRun = tree.run.id;
  const [firstCall] = (await store.table('llmInteractions').find({ where: { turn }, limit: 1 })).items;
  if (firstCall === undefined) throw new Error('no model call');
  const subagent = (await store.table('runs').find({ where: { turn, fn: QualifiedName.parse('hub/subagent') }, limit: 1 })).items[0];
  if (subagent === undefined) throw new Error('no subagent');
  const subAgent = (await store.table('runs').find({ where: { parent: subagent.id, key: SUBAGENT_KEY }, limit: 1 })).items[0];
  if (subAgent === undefined) throw new Error('no subagent agent');
  const flat = (node: typeof tree): string[] => [...node.llmCalls.map((call) => call.model), ...node.children.flatMap(flat)];
  return {
    chat: await chatModel({ store, agentModel: (s) => agentModelOf(hub, s), explain: hub.execution.models?.explain.bind(hub.execution.models) }, record, names),
    answer: await answerModels(store, session, [answer.id], names),
    tree: flat(tree),
    llmCall: (await reads.llm_call({ id: firstCall.id }, viewer)).model,
    modelCalls: (await reads.model_calls({ run: agentRun }, viewer)).items.map((call) => [call.model, call.provider]),
    search: (await reads.query({ list: 'modelCalls', query: {} }, viewer)).items.map((row) => (row !== null && typeof row === 'object' && !Array.isArray(row) ? row['model'] : undefined)),
    transcript: (await runTranscript(hub, subAgent.id, viewer)).llmCalls.map((call) => call.model),
    subagent: (await subagentView(store, { run: subagent.id }, viewer, Date.now())).models,
  };
}

describe('who sees which model a chat uses', () => {
  it('shows everyone by default, and says what the next turn will use and what the last used', async () => {
    expect(await readModelVisibility(running.services.store)).toEqual({ value: { who: 'everyone', except: [] } });
    const seen = await namesFor(MEMBER);
    // nothing chose a model: the hub's default, OpenRouter's router, which picked another model last time
    expect(seen.chat).toMatchObject({ shown: true, next: { source: 'default', model: AUTO, auto: 'router' }, last: { model: AUTO, provider: SCRIPTED_AS, routedTo: ROUTED } });
    expect(seen.chat.last?.at).toBeTypeOf('number');
    expect(seen.answer).toMatchObject({
      shown: true,
      answers: [{ models: [{ model: AUTO, calls: 1, failed: 0, subagent: false }, { model: AUTO, subagent: true }, { model: AUTO, routedTo: ROUTED, calls: 1, subagent: false }] }],
    });
    expect(seen.tree).toContain(AUTO);
    expect(seen.llmCall).toBe(AUTO);
    expect(seen.modelCalls).toContainEqual([AUTO, SCRIPTED_AS]);
    expect(seen.search).toContain(AUTO);
    expect(seen.transcript).toEqual([AUTO]);
    expect(seen.subagent).toEqual([{ model: AUTO, provider: SCRIPTED_AS }]);
  });

  it('blanks every model name for someone the hub hides them from, and never for an admin', async () => {
    const { store } = running.services;
    await show({ who: 'admins', except: [] });
    expect(await seesModels(store, MEMBER)).toBe(false);
    const hidden = await namesFor(MEMBER);
    expect(hidden.chat).toEqual({ shown: false });
    expect(hidden.answer).toMatchObject({ shown: false, answers: [{ models: [{ model: HIDDEN_MODEL, provider: HIDDEN_MODEL }, { model: HIDDEN_MODEL, subagent: true }, { model: HIDDEN_MODEL }] }] });
    expect(JSON.stringify(hidden.answer)).not.toContain(ROUTED);
    expect(new Set(hidden.tree)).toEqual(new Set([HIDDEN_MODEL]));
    expect(hidden.llmCall).toBe(HIDDEN_MODEL);
    expect(new Set(hidden.modelCalls.flat())).toEqual(new Set([HIDDEN_MODEL]));
    expect(new Set(hidden.search)).toEqual(new Set([HIDDEN_MODEL]));
    expect(hidden.transcript).toEqual([HIDDEN_MODEL]);
    expect(hidden.subagent).toBeUndefined();
    // a search that would tell the names apart is refused
    await expect(hubReads(running.services).query({ list: 'modelCalls', query: { filters: [{ field: 'model', op: 'is', value: AUTO }] } }, MEMBER)).rejects.toMatchObject({ status: 403 });
    await expect(hubReads(running.services).query({ list: 'llmCalls', query: { text: 'test' } }, MEMBER)).rejects.toMatchObject({ status: 403 });
    // an admin still sees every name
    const admin = await namesFor(ADMIN);
    expect(admin.llmCall).toBe(AUTO);
    expect(admin.transcript).toEqual([AUTO]);
    expect(admin.chat).toMatchObject({ shown: true });
  });

  it('hides them from chosen people and groups only, and keeps the list only for that choice', async () => {
    const { store } = running.services;
    await show({ who: 'except', except: [TEAM, TEAM] });
    expect((await readModelVisibility(store)).value).toEqual({ who: 'except', except: [TEAM] });
    expect(await seesModels(store, MEMBER)).toBe(false);
    expect(await seesModels(store, { id: ActorId.parse(mintId('actor')), role: 'member' })).toBe(true);
    expect(await seesModels(store, ADMIN)).toBe(true);
    await show({ who: 'everyone', except: [TEAM] });
    expect((await readModelVisibility(store)).value).toEqual({ who: 'everyone', except: [] });
    expect(await seesModels(store, MEMBER)).toBe(true);
  });
});
