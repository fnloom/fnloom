/**
 * How a chat turn's request was made, on a hub with every real module (an in-memory database) and a scripted model:
 * each step from the person's send to the model's first token is logged once per turn (`chat.turn.prep`) and kept on
 * the turn's first model call (`LlmInteraction.prep`), each with its start, its time and the steps it waited on.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, mintId, PrepStep } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, TEST_KEYS, testSettings } from '../api/testing/rig.ts';
import { memoryLog } from '../testing.ts';
import { SCRIPTED_AS, ScriptedProvider, TEST_MODEL, says } from '../execution/testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'harness-turn-prep-'));
let running: RunningHub;
const provider = new ScriptedProvider();
const { log, records } = memoryLog();
const ADA = ActorId.parse(mintId('actor'));
const CLIENT = { timeZone: 'UTC', locale: 'en', now: 0 };

beforeAll(async () => {
  const base = testSettings();
  running = await startHub({
    port: 0, log, pushSender: recordingPush(), signals: false,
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

describe('a chat turn\'s preparing', () => {
  it('logs each step from the send to the first token once, and keeps them on the turn\'s first model call', async () => {
    const { chat, store } = running.services;
    provider.script(says('Hello.'));
    const session = (await chat.sessions.create({ owner: ADA })).id;
    const sent = await chat.turns.send({ session, author: ADA, parts: [{ type: 'text', text: 'Hi there' }], client: CLIENT });
    for (let i = 0; i < 600 && (await store.table('turns').get(sent.turn))?.status === 'running'; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const logged = records.filter((record) => record.msg === 'chat.turn.prep' && record['turn'] === sent.turn);
    expect(logged).toHaveLength(1);
    const steps = PrepStep.array().parse(logged[0]?.['steps']);
    const names = steps.map((step) => step.name);
    // the send's steps, the extras', the agent's first step's, the request and the model's first token, in the order they started
    expect(names).toEqual(expect.arrayContaining(['begin', 'mentions', 'files', 'enrich', 'enrich.decide', 'enrich.recall', 'store', 'save', 'wake', 'agent.seed', 'agent.plan', 'agent.request', 'model.first-token']));
    expect(names.indexOf('begin')).toBe(0);
    expect(names.indexOf('agent.request')).toBeGreaterThan(names.indexOf('agent.plan'));
    expect(steps.map((step) => step.start)).toEqual(steps.map((step) => step.start).toSorted((a, b) => a - b));
    expect(steps.find((step) => step.name === 'files')?.after).toEqual(['compare', 'repliedTo', 'commands', 'mentions']);
    expect(steps.find((step) => step.name === 'model.first-token')?.after).toEqual(['agent.request']);
    const calls = (await store.table('llmInteractions').find({ where: { turn: sent.turn }, limit: 5 })).items;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prep?.map((step) => step.name)).toEqual(names);
  });
});
