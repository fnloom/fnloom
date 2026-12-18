/**
 * Live: the plan model's first call (`hub/plan`) through the hub's LLM gateway on OpenRouter, with Claude Haiku 5.5,
 * a model that takes no `temperature`, asked exactly as the planner asks: a strict structured answer and no sampling
 * settings (with `temperature: 0` OpenRouter found no endpoint and answered 404). One cheap call. Run with
 * `npm run test:live`; skipped without `OPENROUTER_API_KEY`.
 */
import { OpenRouterProvider } from '@aeye/openrouter';
import { env } from '@ayepi/env';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { executionRig, type ExecutionRig } from '../execution/testing.ts';
import { Questions, QUESTIONS_INSTRUCTIONS, questionsPrompt } from './plan-prompts.ts';

/** The key this test reads (a test-only slice: the hub reads provider keys from its stored providers). */
const liveKeys = env({ OPENROUTER_API_KEY: z.string().optional() });

let rig: ExecutionRig | undefined;
afterEach(async () => { await rig?.module.stop(); });

describe('the plan model on a model without temperature (live)', () => {
  const key = liveKeys.get('OPENROUTER_API_KEY');
  it.skipIf(key === undefined)('lists the first questions with Claude Haiku 5.5', async () => {
    rig = await executionRig({ llm: { providers: { openrouter: new OpenRouterProvider({ apiKey: key ?? '' }) } } });
    await rig.module.start();
    const answer = await rig.module.llm.chat({
      request: {
        messages: [{ role: 'system', content: QUESTIONS_INSTRUCTIONS }, { role: 'user', content: questionsPrompt('Pick a name for a small family newsletter.') }],
        maxTokens: 1_500, responseFormat: Questions.responseFormat,
      },
      model: { model: 'anthropic/claude-haiku-5.5' }, provider: 'openrouter',
    }, { purpose: 'live-test' }, new AbortController().signal);
    const read = Questions.read(answer.value);
    console.log(`haiku 5.5: ${String(read?.questions.length ?? 0)} questions, $${answer.cost.toFixed(5)} (${answer.model}): ${answer.value.slice(0, 400)}`);
    expect(read?.questions.length ?? 0).toBeGreaterThan(0);
    expect(answer.cost).toBeLessThan(0.02);
  }, 60_000);
});
