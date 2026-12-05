/**
 * A call to a cold GPU model goes straight to the admin's fallback only when the model policy allows the fallback for
 * it; refused, it stays on the GPU model.
 */
import type { ModelInfo } from '@aeye/ai';
import { RunId, TurnId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { createHubAi } from './ai.ts';
import { LlmCallScope } from './scope.ts';
import { ALICE, OPEN_LIMITS, says, ScriptedProvider, TEST_MODEL } from './testing.ts';

const FALLBACK: ModelInfo = { ...TEST_MODEL, provider: 'openai', id: 'fallback-model', name: 'Fallback' };

function rig(policy: string | undefined) {
  const { log } = memoryLog();
  const gpu = new ScriptedProvider();
  const openai = new ScriptedProvider();
  const asked: string[] = [];
  const ai = createHubAi({
    providers: { openrouter: gpu, openai },
    hooks: {
      before: () => Promise.resolve(), after: () => Promise.resolve(), failed: () => Promise.resolve(),
      allows: (_ctx, _request, model) => { asked.push(`${model.provider}/${model.id}`); return Promise.resolve(policy); },
    },
    // the GPU model is cold, with a fallback set
    cold: {
      isGpu: () => false, fallbackFor: () => 'openai/fallback-model', fallbackModel: () => 'openai/fallback-model', wrap: (provider) => provider,
    },
    log, models: [TEST_MODEL, FALLBACK],
  });
  const call = new LlmCallScope({ run: RunId.parse('run_1'), turn: TurnId.parse('trn_1'), fn: 'tools/helper', actor: ALICE, iteration: 1, priority: 'interactive', limits: OPEN_LIMITS, queuedAt: 0 });
  const chat = () => ai.chat.get({ messages: [{ role: 'user', content: 'hi' }] }, { purpose: 'test', call, metadata: { model: 'test-model' } });
  return { gpu, openai, asked, chat };
}

describe('a call to a cold GPU model', () => {
  it('goes to the fallback when the model policy allows it', async () => {
    const { gpu, openai, asked, chat } = rig(undefined);
    openai.script(says('from the fallback'));
    expect((await chat()).content).toBe('from the fallback');
    expect(asked).toEqual(['openai/fallback-model']);
    expect([gpu.requests.length, openai.requests.length]).toEqual([0, 1]);
  });

  it('stays on the GPU model when the model policy refuses the fallback', async () => {
    const { gpu, openai, asked, chat } = rig('only local models');
    gpu.script(says('from the GPU'));
    expect((await chat()).content).toBe('from the GPU');
    expect(asked).toEqual(['openai/fallback-model']);
    expect([gpu.requests.length, openai.requests.length]).toEqual([1, 0]);
  });
});
