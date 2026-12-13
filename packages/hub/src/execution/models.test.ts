/**
 * Which model a call uses and why (`models.ts`): a model id as it is, automatic choices as selection weights, a category
 * as its first model, else an extension's default for the person, the `chat` role, or the hub's default; and the
 * same reasons as a chat's status bar shows them.
 */
import { ActorId, ModelCategoryId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { testStore } from '../testing.ts';
import { ModelDefaults } from './model-defaults.ts';
import { ModelResolver } from './models.ts';
import { testSettings } from './testing.ts';

const ADA = ActorId.parse('act_ada');
const BEN = ActorId.parse('act_ben');
const CHAT_ROLE = { model: 'role-model', provider: 'ollama' };

async function resolver(options: { role?: boolean; defaults?: boolean } = {}) {
  const store = await testStore();
  await store.table('modelCategories').insert({ id: ModelCategoryId.parse('mct_fast'), name: 'fast', description: 'Fast ones', models: ['m-fast', 'm-faster'] });
  await store.table('modelCategories').insert({ id: ModelCategoryId.parse('mct_empty'), name: 'empty', description: 'None yet', models: [] });
  const defaults = new ModelDefaults();
  defaults.add({ name: 'people', choose: ({ actor }) => (actor === ADA ? { model: 'ada-model', provider: 'models/vllm' } : actor === BEN ? { category: 'fast' } : undefined) });
  return new ModelResolver({
    store, settings: testSettings({}, {}, 'hub-default'),
    roles: { resolve: (role) => Promise.resolve(options.role === true && role === 'chat' ? CHAT_ROLE : undefined) },
    ...(options.defaults === true ? { modelDefaults: defaults } : {}),
  });
}

describe('resolving a model choice', () => {
  it('takes a model as it is, and automatic choices as the weights given', async () => {
    const models = await resolver();
    await expect(models.resolve({ model: 'gpt-x' })).resolves.toEqual({ model: 'gpt-x' });
    await expect(models.resolve({ auto: { cost: 0.5, speed: 0.2, accuracy: 0.3 } })).resolves.toEqual({ weights: { cost: 0.5, speed: 0.2, accuracy: 0.3 } });
    await expect(models.resolve({ auto: {} })).resolves.toEqual({ weights: {} });
  });

  it('takes a category’s first model, else falls back to the chat role, else the hub’s default', async () => {
    await expect((await resolver()).resolve({ category: 'fast' })).resolves.toEqual({ model: 'm-fast' });
    await expect((await resolver()).resolve({ category: 'empty' })).resolves.toEqual({ model: 'hub-default' });
    await expect((await resolver({ role: true })).resolve({ category: 'gone' })).resolves.toEqual(CHAT_ROLE);
  });

  it('asks the extensions’ defaults only for a person’s call with no choice', async () => {
    const models = await resolver({ role: true, defaults: true });
    await expect(models.resolve(undefined, ADA)).resolves.toEqual({ model: 'ada-model', provider: 'models/vllm' });
    await expect(models.resolve(undefined, BEN)).resolves.toEqual({ model: 'm-fast' });
    await expect(models.resolve(undefined, ActorId.parse('act_cat'))).resolves.toEqual(CHAT_ROLE);
    await expect(models.resolve(undefined)).resolves.toEqual(CHAT_ROLE);
  });
});

describe('explaining a chat’s model', () => {
  it('names the chat’s own choice before its agent’s', async () => {
    const models = await resolver();
    await expect(models.explain({ chat: { model: 'gpt-x' }, agent: { model: 'gpt-y' } })).resolves.toEqual({ source: 'chat', model: 'gpt-x' });
    await expect(models.explain({ agent: { model: 'gpt-y' } })).resolves.toEqual({ source: 'agent', model: 'gpt-y' });
    await expect(models.explain({ agent: { auto: { cost: 1 } } })).resolves.toEqual({ source: 'agent', auto: 'weights' });
  });

  it('says a category’s model, and where it falls back to when the category has none', async () => {
    const models = await resolver({ role: true });
    await expect(models.explain({ chat: { category: 'fast' } })).resolves.toEqual({ source: 'chat', auto: 'category', category: 'fast', model: 'm-fast' });
    await expect(models.explain({ chat: { category: 'empty' } })).resolves.toEqual({ source: 'chat', auto: 'category', category: 'empty', model: 'role-model', provider: 'ollama' });
  });

  it('names the person’s default when nothing was chosen, then the chat role, then the hub’s default', async () => {
    const withDefaults = await resolver({ role: true, defaults: true });
    await expect(withDefaults.explain({ actor: ADA })).resolves.toEqual({ source: 'person', model: 'ada-model', provider: 'models/vllm' });
    await expect(withDefaults.explain({ actor: BEN })).resolves.toEqual({ source: 'person', auto: 'category', category: 'fast', model: 'm-fast' });
    await expect(withDefaults.explain({ actor: ActorId.parse('act_cat') })).resolves.toEqual({ source: 'role', model: 'role-model', provider: 'ollama' });
    await expect((await resolver()).explain({})).resolves.toEqual({ source: 'default', model: 'hub-default' });
  });
});
