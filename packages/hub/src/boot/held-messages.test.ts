/**
 * "Wait for these" on a booted hub (every real module, an in-memory database, a scripted model): a message held for
 * the chat's background run calls no model until the run ends; the run reports back (`<background-result>`, a failure
 * too) and that releases the held message, whose turn reads the outcome before the message. A held message called off
 * is never read by the model, and what reported back meanwhile is followed up in a turn of its own.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, mintId, RunId, type Run, type SessionId, type TurnId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, says } from '../execution/testing.ts';
import { AGENT_KIND } from '../execution/index.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-held-'));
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

async function send(session: SessionId, text: string, waitFor?: RunId[]) {
  return running.services.chat.turns.send({ session, author: ADA, parts: [{ type: 'text', text }], client: CLIENT, ...(waitFor === undefined ? {} : { waitFor }) });
}

async function settled(turn: TurnId): Promise<void> {
  await until('the turn to settle', async () => (await running.services.store.table('turns').get(turn))?.status !== 'running');
}

/**
 * A chat whose first turn left a call of its agent running in the background (as a call does when the person moves
 * it there): the call's run, a child of that turn's agent run.
 */
async function chatWithBackgroundCall(title: string): Promise<{ session: SessionId; run: RunId }> {
  const { chat, store } = running.services;
  const session = (await chat.sessions.create({ owner: ADA, title })).id;
  provider.script(says('Started the report; it runs in the background.'));
  const first = await send(session, 'Build the yearly report');
  await settled(first.turn);
  const agent = (await store.table('runs').find({ where: { turn: first.turn, kind: AGENT_KIND }, limit: 1 })).items[0];
  if (agent === undefined) throw new Error('no agent run');
  const run = RunId.parse(mintId('run'));
  const call: Run = {
    id: run, fn: agent.fn, fnVersion: agent.fnVersion, kind: 'native', system: agent.system, parent: agent.id, root: agent.root, turn: first.turn, session, key: `bg:${run}`,
    actor: ADA, caller: agent.caller, args: {}, status: 'running', allowed: { cancel: true, pause: false, background: true }, cost: 0, totalCost: 0, priority: agent.priority,
    background: true, attempt: 1, errors: [], stateChanges: [], createdAt: 2,
  };
  await store.table('runs').insert(call);
  return { session, run };
}

/** The model requests sent so far that hold the text. */
function askedWith(text: string, from: number): string[] {
  return provider.requests.slice(from).map((request) => JSON.stringify(request.messages)).filter((messages) => messages.includes(text));
}

describe('a message held for the chat\'s background runs', () => {
  it('calls no model until the run ends, then answers with the run\'s outcome (a failure) read before the message', async () => {
    const { store } = running.services;
    const { session, run } = await chatWithBackgroundCall('Held');
    const before = provider.requests.length;
    const held = await send(session, 'Once that is done, email it to Bo', [run]);
    expect(held.message.hold).toEqual({ runs: [run], state: 'waiting' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(provider.requests.length).toBe(before);
    expect((await store.table('turns').get(held.turn))?.status).toBe('running');

    provider.script(says('The report failed (the disk is full), so there is nothing to email yet.'));
    await running.services.execution.runs.settle(run, { status: 'failed', error: { class: 'fatal', message: 'The disk is full.' } });
    await settled(held.turn);
    expect((await store.table('turns').get(held.turn))?.status).toBe('done');
    expect((await store.table('messages').get(held.message.id))?.hold?.state).toBe('sent');
    // one model call, for the held message: it read the run's failure, reported back, before the message
    const [request] = askedWith('email it to Bo', before);
    expect(provider.requests.length).toBe(before + 1);
    expect(request).toContain('background-result');
    expect(request).toContain('The disk is full.');
    expect(request?.indexOf('The disk is full.')).toBeLessThan(request?.indexOf('email it to Bo') ?? 0);
  });

  it('is called off: the model never reads it, and the run that reported back meanwhile is followed up', async () => {
    const { store, chat } = running.services;
    const { session, run } = await chatWithBackgroundCall('Called off');
    const other = (await chatWithBackgroundCall('Other')).run;
    // the held message waits on its chat's run (a run of another chat is left out)
    const before = provider.requests.length;
    const held = await send(session, 'Then translate it to French', [run, other]);
    expect(held.message.hold?.runs).toEqual([run]);
    expect(await chat.turns.hold({ session, turn: held.turn, action: 'cancel', by: ADA })).toBe(true);
    expect((await store.table('turns').get(held.turn))?.status).toBe('cancelled');

    provider.script(says('The report is ready.'));
    await running.services.execution.runs.settle(run, { status: 'done', result: 'report.pdf' });
    await until('the follow-up', () => provider.requests.length > before);
    await until('the follow-up to settle', async () => (await store.table('turns').count({ session, status: 'running' })) === 0);
    expect(askedWith('translate it to French', before)).toEqual([]);
    expect(askedWith('background-result', before)).toHaveLength(1);
  });
});
