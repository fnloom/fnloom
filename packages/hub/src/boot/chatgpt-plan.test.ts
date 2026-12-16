/**
 * ChatGPT plans on the hub as it ships: its real model sources (no scripted one stands in), so the modules are built
 * the way production builds them, and whose models are listed where.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorId, CHATGPT_PROVIDER, mintId, SecretId, type Actor } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordingPush, testSettings } from '../api/testing/rig.ts';
import { capabilities } from '../api/web/chat.ts';
import { memoryLog } from '../testing.ts';
import type { RunningHub } from './index.ts';
import { hubModules } from './modules.ts';
import { startHub } from './start.ts';

const dir = mkdtempSync(join(tmpdir(), 'fnloom-chatgpt-'));
let running: RunningHub;
const person = (name: string): Extract<Actor, { kind: 'user' }> => ({
  id: ActorId.parse(mintId('actor')), kind: 'user', name, about: '', email: `${name}@example.com`, role: 'admin', createdAt: 1, disabled: false,
});
const ada = person('ada');
const bob = person('bob');

beforeAll(async () => {
  const base = testSettings();
  running = await startHub({
    port: 0, log: memoryLog().log, pushSender: recordingPush(), signals: false,
    keyMaker: { secret: () => 'k'.repeat(48), vapid: () => ({ publicKey: 'pub', privateKey: 'priv' }) },
    settings: {
      ...base,
      hubEnv: { ...base.hubEnv, FNLOOM_DB_FILE: ':memory:', FNLOOM_KEYS_FILE: join(dir, 'keys.json'), FNLOOM_FILES_DIR: join(dir, 'files'), FNLOOM_SYSTEMS_DIR: join(dir, 'systems') },
      logEnv: { ...base.logEnv, FNLOOM_LOG_FILES: false },
    },
    modules: hubModules(),
  });
  const { store } = running.services;
  await store.table('actors').insert(ada);
  await store.table('actors').insert(bob);
  await store.table('chatgptPlans').insert({
    actor: ada.id, secret: SecretId.parse('sec_plan'), status: 'connected', models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }], modelsAt: Date.now(), updatedAt: 1,
  });
  await running.services.execution.providers.reload();
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('a ChatGPT plan on a running hub', () => {
  it('puts its models in its person\'s picker and no one else\'s', async () => {
    const { services } = running;
    const offered = async (who: typeof ada): Promise<string[]> => (await capabilities(services, who)).models.map((model) => `${model.provider}/${model.id}`);
    expect(await offered(ada)).toContain(`${CHATGPT_PROVIDER}/gpt-6.2-sol`);
    expect(await offered(bob)).not.toContain(`${CHATGPT_PROVIDER}/gpt-6.2-sol`);
    expect(await services.models.chatgpt.view(ada.id)).toMatchObject({ offered: true, status: 'connected' });
  });

  it('can\'t be what a role uses for everyone', async () => {
    const view = await running.services.models.roles.resolveModel('chat', { model: { model: `${CHATGPT_PROVIDER}/gpt-6.2-sol` } });
    expect(view).toHaveProperty('problem');
  });
});
