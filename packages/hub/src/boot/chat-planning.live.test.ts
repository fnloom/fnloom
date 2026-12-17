/**
 * Live: planning is first class in a chat, on a real hub (every real module, an in-memory database) and a cheap
 * OpenRouter model (`liveModels()`). The person asks, in plain words, to plan something new; the chat agent, told about
 * planning by the hub's Planning item and with hub/ctx_plan in its tools from the start, calls hub/ctx_plan on its own
 * (never hub/plan_agent, and without searching for how). The plan run is cancelled as soon as it starts, so the test
 * spends a few cents at most. Skipped without `OPENROUTER_API_KEY`. Run with `npm run test:live`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, mintId, QualifiedName, type RunId } from '@fnloom/core';
import { liveModels } from '@fnloom/sdk/server/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { recordingPush, testSettings } from '../api/testing/rig.ts';
import { openRouterProviders } from '../execution/providers.ts';
import { memoryLog } from '../testing.ts';
import { modelEnv } from './env.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

/** The most the whole test may spend, in USD. */
const CAP = 0.05;
const dir = mkdtempSync(join(tmpdir(), 'harness-chat-planning-live-'));
const ADA = ActorId.parse(mintId('actor'));
const PLAN = QualifiedName.parse('hub/ctx_plan');
let running: RunningHub | undefined;

afterAll(async () => {
  await running?.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('planning in a chat (live)', () => {
  const key = modelEnv.get('OPENROUTER_API_KEY');
  it.skipIf(key === undefined)('asked to plan something new, the chat calls hub/ctx_plan', { timeout: 300_000 }, async () => {
    const model = liveModels()[0] ?? 'openai/gpt-6-luna';
    const base = testSettings();
    const hub = await startHub({
      port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
      keyMaker: { secret: () => 'k'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
      settings: {
        ...base,
        hubEnv: { ...base.hubEnv, FNLOOM_DB_FILE: ':memory:', FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
        logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
        modelEnv: { ...base.modelEnv, FNLOOM_DEFAULT_MODEL: model },
        queueEnv: { ...base.queueEnv, FNLOOM_TURN_COST: CAP },
      },
      modules: hubModules({ llm: () => ({ providers: openRouterProviders(key) }) }),
    });
    running = hub;
    const { store, chat, models, execution } = hub.services;
    await store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
    // planning needs the plan and decision models
    await models.roles.set({ role: 'plan', model: { model } }, ADA);
    await models.roles.set({ role: 'decide', model: { model }, threshold: 0.5 }, ADA);
    for (let i = 0; i < 200 && (await hub.services.catalog.fn(PLAN))?.available !== true; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));

    const session = (await chat.sessions.create({ owner: ADA })).id;
    const sent = await chat.turns.send({
      session, author: ADA, client: { timeZone: 'UTC', locale: 'en', now: Date.now() },
      parts: [{ type: 'text', text: 'Let\'s plan a new system for keeping track of who borrowed which of our shared tools.' }],
    });
    // the plan run, cancelled once it starts: what matters is that the chat made it
    let plan: { readonly id: RunId } | undefined;
    for (let i = 0; i < 1_200; i += 1) {
      plan = (await store.table('runs').find({ where: { turn: sent.turn, fn: PLAN }, limit: 1 })).items[0];
      if (plan !== undefined || (await store.table('turns').get(sent.turn))?.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (plan !== undefined) await execution.runs.cancel(plan.id, ADA);
    const called = (await store.table('runs').find({ where: { turn: sent.turn }, limit: 50 })).items.map((run) => run.fn);
    const spent = (await store.table('llmInteractions').find({ limit: 500 })).items.reduce((sum, one) => sum + one.cost, 0);
    const report = { model, called, spent };
    console.info('live.chat-planning', report);
    const out = process.env['FNLOOM_LIVE_REPORT'];
    if (out !== undefined && out !== '') writeFileSync(out, JSON.stringify(report, null, 2));
    expect(called, 'the chat did not make a plan').toContain(PLAN);
    expect(called).not.toContain('hub/plan_agent');
    expect(spent).toBeLessThan(CAP);
  });
});
