/**
 * A stuck chat as it happened on a real hub, here on a booted hub (every real module, an in-memory database, a scripted model): a model call that
 * streams nothing, the person presses Stop, undoes the turn, and sends "Keep going" at once. The new turn must call
 * the model and answer (nothing of the cancelled run holds it: no call slot, no lock, no stale stream). And a model
 * that sends nothing at all is stopped after the model wait and its step tried again, the chat told so, instead of
 * "Working…" for minutes.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, mintId, type SessionId, type TurnId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { hangs, SCRIPTED_AS, ScriptedProvider, TEST_MODEL, says } from '../execution/testing.ts';
import { AGENT_KIND } from '../execution/index.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-stuck-'));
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
      hubEnv: { ...base.hubEnv, FNLOOM_DB_FILE: ':memory:', FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
      // the model wait off at first (the hub it happened on had none): the first test's call waits until it is stopped
      executionEnv: { ...base.executionEnv, FNLOOM_MODEL_FIRST_TOKEN_WAIT: 0, FNLOOM_MODEL_STREAM_GAP: 0, FNLOOM_LLM_RETRY_WAIT: 5 },
    },
    modules: hubModules({ llm: () => ({ providers: { [SCRIPTED_AS]: provider }, models: [TEST_MODEL] }) }),
  });
  await running.services.store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function until(what: string, done: () => Promise<boolean> | boolean, tries = 1_000): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function send(session: SessionId, text: string) {
  return running.services.chat.turns.send({ session, author: ADA, parts: [{ type: 'text', text }], client: CLIENT });
}

async function settledTurn(turn: TurnId): Promise<string> {
  await until('the turn to settle', async () => (await running.services.store.table('turns').get(turn))?.status !== 'running');
  return (await running.services.store.table('turns').get(turn))?.status ?? 'gone';
}

async function agentRun(turn: TurnId) {
  const run = (await running.services.store.table('runs').find({ where: { turn, kind: AGENT_KIND }, limit: 1 })).items[0];
  if (run === undefined) throw new Error('no agent run');
  return run;
}

/** The last assistant message's text in the chat. */
async function lastAnswer(session: SessionId): Promise<string> {
  const rows = await running.services.store.table('messages').find({ where: { session, role: 'assistant' }, order: [['createdAt', 'desc']], limit: 1 });
  return (rows.items[0]?.parts ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('');
}

describe('a chat whose model streamed nothing', () => {
  it('answers the next message after Stop and undo: nothing of the cancelled turn holds it', async () => {
    const { chat, store } = running.services;
    const session = (await chat.sessions.create({ owner: ADA, title: 'Can you make artifacts' })).id;
    provider.script(hangs());
    const first = await send(session, 'Can you make artifacts?');
    const stuck = await agentRun(first.turn);
    // the model call went out and nothing comes back
    await until('the model call to go out', async () => (await store.table('modelCalls').find({ where: { run: stuck.id }, limit: 1 })).items[0]?.status === 'running');

    // Stop, then undo the turn and send again at once, as the chat does
    await chat.sessions.control(session, 'cancel', ADA);
    expect(await settledTurn(first.turn)).toBe('cancelled');
    await chat.undo.undoTurn(first.turn, ADA);
    provider.script(says('Yes: documents, sheets, decks and pages.'));
    const next = await send(session, 'Keep going');

    expect(await settledTurn(next.turn)).toBe('done');
    const answered = await agentRun(next.turn);
    const calls = (await store.table('modelCalls').find({ where: { run: answered.id }, limit: 5 })).items;
    expect(calls.map((call) => call.status)).toEqual(['done']);
    expect(await lastAnswer(session)).toBe('Yes: documents, sheets, decks and pages.');
    // the cancelled call's record closed as stopped by the person, not left running
    const old = (await store.table('modelCalls').find({ where: { run: stuck.id }, limit: 5 })).items;
    expect(old.map((call) => [call.status, call.failure?.kind])).toEqual([['aborted', 'stopped']]);
  });

  it('stops a call that sends nothing after the admin’s wait, tries again and answers, the chat told so', async () => {
    const { chat, store } = running.services;
    await store.table('hubOptions').put({ key: 'modelWait', value: { firstToken: 1, gap: 1, retries: 1, note: 0 }, setBy: ADA, updatedAt: 1 });
    // the execution module reads the setting again every few seconds
    await new Promise((resolve) => setTimeout(resolve, 5_500));
    const session = (await chat.sessions.create({ owner: ADA, title: 'Quiet model' })).id;
    provider.script(hangs(), says('Sorry for the wait: here it is.'));
    const sent = await send(session, 'Keep going');
    expect(await settledTurn(sent.turn)).toBe('done');
    const run = await agentRun(sent.turn);
    const calls = (await store.table('modelCalls').find({ where: { run: run.id }, limit: 5 })).items.sort((a, b) => a.status.localeCompare(b.status));
    expect(calls.map((call) => [call.status, call.failure?.kind])).toEqual([['done', undefined], ['failed', 'timeout']]);
    expect(calls[1]?.error).toBe('The model didn\'t answer in 1 s, so the hub stopped waiting. Try again, or pick another model for this chat.');
    expect(await lastAnswer(session)).toBe('Sorry for the wait: here it is.');
    await store.table('hubOptions').remove('modelWait');
  }, 30_000);
});
