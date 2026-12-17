/**
 * A fn the person runs in a chat (a page's "open in chat", a card's Plan deeper or Run again, `!fn`), on a hub with every
 * real module (an in-memory database) and a scripted model: the run is the turn, and nothing else happens. No model is
 * called when it ends, its turn closes the way the run ends and the chat rests (nothing left running, no time limit
 * ticking), until the person says something; the agent then reads the run in the chat's history as usual.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, mintId, QualifiedName, type SessionId, type TurnId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, says } from '../execution/testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-person-runs-'));
let running: RunningHub;
const provider = new ScriptedProvider();
const ADA = ActorId.parse(mintId('actor'));
const CLIENT = { timeZone: 'UTC', locale: 'en', now: 0 };
const LIST = QualifiedName.parse('hub/chats_list');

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

const turnOf = async (turn: TurnId) => running.services.store.table('turns').get(turn);
const sessionOf = async (session: SessionId) => running.services.store.table('sessions').get(session);

describe('a fn the person runs in a chat', () => {
  it('ends with its run: no model call, the turn closed, the chat idle; the agent reads it once the person speaks', async () => {
    const { chat, store } = running.services;
    const session = (await chat.sessions.create({ owner: ADA, title: 'Opened from a page' })).id;
    const before = provider.requests.length;
    const { turn, run } = await chat.turns.invoke({ session, author: ADA, fn: LIST, args: {}, client: CLIENT });
    await until('the run to settle', async () => (await store.table('runs').get(run))?.status === 'done');
    await until('the turn to close', async () => (await turnOf(turn))?.status !== 'running');
    // give anything that would follow the run (an agent turn, chat suggestions) time to start
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(provider.requests.length).toBe(before);
    expect(await turnOf(turn)).toMatchObject({ status: 'done', root: run });
    expect((await turnOf(turn))?.endedAt).toBeTypeOf('number');
    expect(await sessionOf(session)).toMatchObject({ status: 'idle' });
    expect(await store.table('turns').count({ session, status: 'running' })).toBe(0);
    const messages = (await store.table('messages').find({ where: { session }, limit: 10 })).items;
    expect(messages.map((m) => m.role)).toEqual(['user']);
    expect(messages[0]?.parts).toEqual([{ type: 'invocation', run, fn: LIST }]);
    // the person speaks: now the agent answers, reading the run in the chat's history
    provider.script(says('Here is what that found.'));
    const sent = await chat.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'What did that show?' }], client: CLIENT });
    await until('the answer', async () => (await turnOf(sent.turn))?.status !== 'running');
    expect(provider.requests.length).toBe(before + 1);
    expect(JSON.stringify(provider.requests.at(-1)?.messages)).toContain('chats_list');
    expect(await sessionOf(session)).toMatchObject({ status: 'idle' });
  });
});
