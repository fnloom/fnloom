/** The hub's model views are kept per model, and made again when the model changes. */
import { OpenRouterProvider } from '@aeye/openrouter';
import { describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { AeyeLlm, createHubAi, type HubAiHooks } from './ai.ts';

const hooks: Pick<HubAiHooks, 'before' | 'after' | 'failed'> = { before: () => Promise.resolve(), after: () => Promise.resolve(), failed: () => Promise.resolve() };

function made() {
  const { log } = memoryLog();
  const ai = createHubAi({ providers: { openrouter: new OpenRouterProvider({ apiKey: 'k', defaultParams: { appName: 'harness' } }) }, hooks, log });
  return { ai, engine: new AeyeLlm(ai) };
}

describe('model views', () => {
  it('gives the same views on every call while nothing changed', () => {
    const { engine } = made();
    const first = engine.models();
    expect(first.length).toBeGreaterThan(10);
    expect(engine.models()).toEqual(first);
    expect(new Set(first.map((view) => `${view.provider}/${view.id}`)).size).toBe(first.length);
  });

  it('shows a model\'s new pricing once the model list has it', () => {
    const { ai, engine } = made();
    const view = engine.models().find((one) => one.pricing !== undefined);
    if (view === undefined) throw new Error('no priced model');
    const model = ai.registry.getModel(`${view.provider}/${view.id}`);
    if (model === undefined) throw new Error('no model');
    ai.registry.registerModel({ ...model, pricing: { ...model.pricing, text: { input: 123, output: 456 } } });
    const after = engine.models().find((one) => one.provider === view.provider && one.id === view.id);
    expect(after?.pricing).toMatchObject({ input: 123, output: 456 });
  });

  it('prices a provider\'s free variant at nothing, and leaves another model with no price unknown', () => {
    const { ai, engine } = made();
    const view = engine.models()[0];
    const model = view === undefined ? undefined : ai.registry.getModel(`${view.provider}/${view.id}`);
    if (model === undefined) throw new Error('no model');
    for (const id of ['acme/tiny:free', 'acme/tiny']) ai.registry.registerModel({ ...model, id, pricing: {} });
    const pricing = (id: string) => engine.models().find((one) => one.id === id)?.pricing;
    expect(pricing('acme/tiny:free')).toEqual({ input: 0, output: 0 });
    expect(pricing('acme/tiny')).toBeUndefined();
  });
});
