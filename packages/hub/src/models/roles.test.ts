import { ActorId, ProviderId, RoleChoice, SecretId, type ModelInfo } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { MemoryEventBus } from '../bus/memory.ts';
import { memoryLog, testStore } from '../testing.ts';
import { defaultChoice, dictationOf, resolveChoice, roleModel, StoreModelRoles, type RoleDefaults } from './roles.ts';

const ADMIN = ActorId.parse('act_admin');
const WHISPER: ModelInfo = { id: 'whisper-1', provider: 'openai', name: 'Whisper', capabilities: ['hearing'] };
const GPT: ModelInfo = { id: 'gpt-4o', provider: 'openai', name: 'GPT-4o', capabilities: ['chat', 'vision', 'hearing'], pricing: { input: 2.5, output: 10 } };
const CHEAP: ModelInfo = { id: 'openai/gpt-4o-mini', provider: 'openrouter', name: 'mini', capabilities: ['chat', 'vision'], pricing: { input: 0.15, output: 0.6 } };
const TTS: ModelInfo = { id: 'tts-1', provider: 'openai', name: 'TTS', capabilities: ['audio'] };
const JUDGE: ModelInfo = { id: 'judge', provider: 'ollama', name: 'Judge', capabilities: ['decision'], maxQuestions: 64 };
const OFFERED = [WHISPER, GPT, CHEAP, TTS, JUDGE];
const OPENAI = ProviderId.parse('prv_openai');
const kinds = (id: ProviderId) => (id === OPENAI ? 'openai' : undefined);
const NO_CATEGORIES = new Map<string, readonly string[]>();

async function roles(defaults: RoleDefaults = { FNLOOM_DEFAULT_MODEL: 'openrouter/auto', FNLOOM_TRANSCRIBE_MODEL: '' }, offered: readonly ModelInfo[] = OFFERED) {
  const store = await testStore();
  const bus = new MemoryEventBus(() => undefined);
  let changed = 0;
  bus.subscribe('capabilities.changed', () => { changed += 1; });
  const roleChanges: string[] = [];
  bus.subscribe('model.role.changed', ({ role }) => { roleChanges.push(role); });
  await store.table('providers').insert({ id: OPENAI, config: { provider: 'openai', apiKey: SecretId.parse('sec_1') }, createdAt: 0 });
  const service = new StoreModelRoles({ store, bus, clock: () => 5, log: memoryLog().log, defaults, models: () => Promise.resolve(offered) });
  return { service, store, changed: () => changed, roleChanges };
}

describe('role defaults', () => {
  it('come from env: chat from the default model, transcription from the transcription model, dictation in the browser unless a dictation model is set, others off', () => {
    const env = { FNLOOM_DEFAULT_MODEL: 'm', FNLOOM_TRANSCRIBE_MODEL: 'whisper-1' };
    expect(defaultChoice('chat', env)).toEqual({ role: 'chat', model: { model: 'm' } });
    expect(defaultChoice('transcribe', env)).toEqual({ role: 'transcribe', model: { model: 'whisper-1' } });
    // dictation uses the browser's speech recognition until an admin (or FNLOOM_DICTATION_MODEL) names a model
    expect(defaultChoice('dictate', env)).toEqual({ role: 'dictate', engine: { engine: 'browser' } });
    expect(defaultChoice('dictate', { ...env, FNLOOM_DICTATION_MODEL: 'gpt-live-transcribe' })).toEqual({ role: 'dictate', engine: { engine: 'model', model: { model: 'gpt-live-transcribe' } } });
    expect(defaultChoice('speak', env)).toBeUndefined();
    expect(defaultChoice('dictate', { ...env, FNLOOM_TRANSCRIBE_MODEL: '' })).toEqual({ role: 'dictate', engine: { engine: 'browser' } });
    expect(defaultChoice('plan', env)).toBeUndefined();
    expect(defaultChoice('decide', env)).toBeUndefined();
    expect(defaultChoice('decide', { ...env, FNLOOM_DECIDE_MODEL: 'typesafe/jev-1.14' })).toEqual({ role: 'decide', model: { model: 'typesafe/jev-1.14' }, threshold: 0.5 });
    expect(defaultChoice('plan', { ...env, FNLOOM_PLAN_MODEL: 'anthropic/claude-haiku-5.5' })).toEqual({ role: 'plan', model: { model: 'anthropic/claude-haiku-5.5' } });
    expect(defaultChoice('metadata', env)).toBeUndefined();
    expect(defaultChoice('metadata', { ...env, FNLOOM_METADATA_MODEL: 'anthropic/claude-haiku-5.5' })).toEqual({ role: 'metadata', model: { model: 'anthropic/claude-haiku-5.5' } });
  });

  it('name no model for dictation in the browser', () => {
    expect(roleModel({ role: 'dictate', engine: { engine: 'browser' } })).toBeUndefined();
    expect(roleModel({ role: 'dictate', engine: { engine: 'model', model: { model: 'x' }, provider: OPENAI } })).toEqual({ model: { model: 'x' }, provider: OPENAI });
  });
});

describe('resolving a choice', () => {
  it('finds the model among those offered, by id or provider/id, and checks it can do the job', () => {
    expect(resolveChoice('transcribe', { model: { model: 'whisper-1' } }, OFFERED, kinds, NO_CATEGORIES)).toEqual({ model: 'whisper-1', provider: 'openai' });
    expect(resolveChoice('describe', { model: { model: 'openrouter/openai/gpt-4o-mini' } }, OFFERED, kinds, NO_CATEGORIES)).toEqual({ model: 'openai/gpt-4o-mini', provider: 'openrouter' });
    expect(resolveChoice('transcribe', { model: { model: 'openai/gpt-4o-mini' } }, OFFERED, kinds, NO_CATEGORIES)).toEqual({ problem: "openai/gpt-4o-mini can't do hearing, which transcribe needs." });
    expect(resolveChoice('speak', { model: { model: 'nope' } }, OFFERED, kinds, NO_CATEGORIES)).toEqual({ problem: 'No configured provider offers nope.' });
  });

  it('keeps to a pinned provider, and takes an unlisted model from it on trust', () => {
    expect(resolveChoice('describe', { model: { model: 'openai/gpt-4o-mini' }, provider: OPENAI }, OFFERED, kinds, NO_CATEGORIES)).toEqual({ model: 'openai/gpt-4o-mini', provider: 'openai' });
    expect(resolveChoice('describe', { model: { model: 'x' }, provider: ProviderId.parse('prv_gone') }, OFFERED, kinds, NO_CATEGORIES)).toEqual({ problem: 'There is no provider prv_gone.' });
  });

  it('takes a category’s first model, and the cheapest able model for automatic choice', () => {
    expect(resolveChoice('transcribe', { model: { category: 'ears' } }, OFFERED, kinds, new Map([['ears', ['whisper-1']]]))).toEqual({ model: 'whisper-1', provider: 'openai' });
    expect(resolveChoice('describe', { model: { auto: {} } }, OFFERED, kinds, NO_CATEGORIES)).toEqual({ model: 'openai/gpt-4o-mini', provider: 'openrouter' });
    expect(resolveChoice('speak', { model: { auto: {} } }, [GPT], kinds, NO_CATEGORIES)).toEqual({ problem: 'No configured provider offers a model that can do audio.' });
  });
});

describe('model roles', () => {
  it('fall back to env, then a setting wins, and clearing goes back', async () => {
    const { service, changed } = await roles({ FNLOOM_DEFAULT_MODEL: '', FNLOOM_TRANSCRIBE_MODEL: 'whisper-1' });
    expect(await service.get('transcribe')).toEqual({ role: 'transcribe', from: 'env', choice: { role: 'transcribe', model: { model: 'whisper-1' } }, resolved: { model: 'whisper-1', provider: 'openai' } });
    expect(await service.get('speak')).toEqual({ role: 'speak', from: 'none' });
    const set = await service.set({ role: 'transcribe', model: { model: 'gpt-4o' }, language: 'fr' }, ADMIN);
    expect(set).toMatchObject({ from: 'setting', resolved: { model: 'gpt-4o', provider: 'openai' } });
    expect(await service.resolve('transcribe')).toEqual({ model: 'gpt-4o', provider: 'openai' });
    expect(await service.clear('transcribe', ADMIN)).toMatchObject({ from: 'env', resolved: { model: 'whisper-1' } });
    expect(changed()).toBe(2);
    expect((await service.list()).map((r) => r.role)).toEqual(['chat', 'transcribe', 'dictate', 'speak', 'describe', 'ocr', 'decide', 'metadata', 'plan', 'plan_agent', 'sweep_check', 'sweep_write', 'compact', 'image', 'source_pick', 'chat_suggest', 'action_messages']);
  });

  it('give the plan agent the Chat model until one of its own is set', async () => {
    const { service } = await roles({ FNLOOM_DEFAULT_MODEL: 'openai/gpt-4o-mini', FNLOOM_TRANSCRIBE_MODEL: '' });
    const borrowed = await service.get('plan_agent');
    expect(borrowed).toMatchObject({ role: 'plan_agent', from: 'env', resolved: { model: 'openai/gpt-4o-mini' } });
    expect(borrowed.fallback).toEqual({ role: 'chat', reason: 'No model is set for this role, so it uses the Chat model (openai/gpt-4o-mini).' });
    await service.set({ role: 'plan_agent', model: { model: 'gpt-4o' } }, ADMIN);
    expect(await service.get('plan_agent')).toMatchObject({ from: 'setting', resolved: { model: 'gpt-4o' } });
  });

  it('give chat suggestions the Chat model until one of their own is set, and follow a change of it', async () => {
    const { service, roleChanges } = await roles({ FNLOOM_DEFAULT_MODEL: 'openai/gpt-4o-mini', FNLOOM_TRANSCRIBE_MODEL: '' });
    const borrowed = await service.get('chat_suggest');
    expect(borrowed).toMatchObject({ role: 'chat_suggest', from: 'env', choice: { role: 'chat_suggest', model: { model: 'openai/gpt-4o-mini' } }, resolved: { model: 'openai/gpt-4o-mini', provider: 'openrouter' } });
    expect(borrowed.fallback).toEqual({ role: 'chat', reason: 'No model is set for this role, so it uses the Chat model (openai/gpt-4o-mini).' });
    expect(await service.isSet('chat_suggest')).toBe(true);
    await service.set({ role: 'chat', model: { model: 'gpt-4o' } }, ADMIN);
    expect(roleChanges).toContain('chat_suggest');
    await service.set({ role: 'chat_suggest', model: { model: 'openai/gpt-4o-mini' } }, ADMIN);
    expect(await service.get('chat_suggest')).toMatchObject({ from: 'setting', resolved: { model: 'openai/gpt-4o-mini' } });
    expect((await service.get('chat_suggest')).fallback).toBeUndefined();
    // a role that can't chat isn't taken
    expect(await service.set({ role: 'chat_suggest', model: { model: 'judge' } }, ADMIN)).toMatchObject({ resolved: { problem: "judge can't do chat, which chat_suggest needs." } });
  });

  it('keep the decide role to decision models, with its threshold, and resolve a job’s own choice the same way', async () => {
    const { service } = await roles();
    expect(await service.get('decide')).toEqual({ role: 'decide', from: 'none' });
    const set = await service.set(RoleChoice.parse({ role: 'decide', model: { model: 'judge' } }), ADMIN);
    expect(set).toEqual({ role: 'decide', from: 'setting', choice: { role: 'decide', model: { model: 'judge' }, threshold: 0.5 }, resolved: { model: 'judge', provider: 'ollama' } });
    await service.set({ role: 'decide', model: { model: 'gpt-4o' }, threshold: 0.7 }, ADMIN);
    expect((await service.get('decide')).resolved).toEqual({ problem: "gpt-4o can't do decision, which decide needs." });
    expect(await service.resolveModel('decide', { model: { model: 'judge' } })).toEqual({ model: 'judge', provider: 'ollama' });
    expect(await service.resolveModel('decide', { model: { auto: {} } })).toEqual({ model: 'judge', provider: 'ollama' });
    expect(RoleChoice.safeParse({ role: 'decide', model: { model: 'judge' }, threshold: 1.5 }).success).toBe(false);
  });

  it('say whether a role is set without resolving it, and announce each set and clear so the fns that need it follow (plan item 7)', async () => {
    const { service, roleChanges } = await roles();
    expect(await service.isSet('decide')).toBe(false);
    expect(await service.isSet('chat')).toBe(true);
    await service.set(RoleChoice.parse({ role: 'decide', model: { model: 'judge' } }), ADMIN);
    expect(await service.isSet('decide')).toBe(true);
    await service.clear('decide', ADMIN);
    expect(await service.isSet('decide')).toBe(false);
    // clearing a role with nothing stored changes nothing, so it announces nothing
    await service.clear('decide', ADMIN);
    // the metadata role falls back to the decide role's model, the sweep's roles to those two and the source file picker to decide, so they follow each change of it
    expect(roleChanges).toEqual(['decide', 'metadata', 'sweep_check', 'source_pick', 'sweep_write', 'action_messages', 'decide', 'metadata', 'sweep_check', 'source_pick', 'sweep_write', 'action_messages']);
  });

  it('give the metadata role the decide model when it can chat, else the chat model, and say which and why', async () => {
    // a decision model that can't chat (as typesafe/jev-1.14), from the env as an install sets it
    const { service } = await roles({ FNLOOM_DEFAULT_MODEL: 'openai/gpt-4o-mini', FNLOOM_TRANSCRIBE_MODEL: '', FNLOOM_DECIDE_MODEL: 'judge' });
    const borrowed = await service.get('metadata');
    expect(borrowed).toMatchObject({ role: 'metadata', from: 'env', choice: { role: 'metadata', model: { model: 'openai/gpt-4o-mini' } }, resolved: { model: 'openai/gpt-4o-mini', provider: 'openrouter' } });
    expect(borrowed.fallback?.role).toBe('chat');
    expect(borrowed.fallback?.reason).toBe("No metadata model is set and the Decisions model (judge) can't be used (judge can't do chat, which metadata needs), so it uses the Chat model (openai/gpt-4o-mini).");
    expect(await service.resolve('metadata')).toEqual({ model: 'openai/gpt-4o-mini', provider: 'openrouter' });

    // a decide model that can chat is used itself
    await service.set({ role: 'decide', model: { model: 'gpt-4o' }, threshold: 0.5 }, ADMIN);
    const decide = await service.get('metadata');
    expect(decide).toMatchObject({ choice: { model: { model: 'gpt-4o' } }, resolved: { model: 'gpt-4o', provider: 'openai' }, fallback: { role: 'decide' } });

    // a metadata model of its own borrows nothing
    await service.set({ role: 'metadata', model: { model: 'gpt-4o' } }, ADMIN);
    expect((await service.get('metadata')).fallback).toBeUndefined();
  });

  it('give action messages the metadata model until a model of their own is set', async () => {
    const off = await roles({ FNLOOM_DEFAULT_MODEL: '', FNLOOM_TRANSCRIBE_MODEL: '' });
    expect(await off.service.get('action_messages')).toEqual({ role: 'action_messages', from: 'none' });
    const { service } = await roles({ FNLOOM_DEFAULT_MODEL: 'gpt-4o', FNLOOM_TRANSCRIBE_MODEL: '', FNLOOM_METADATA_MODEL: 'openai/gpt-4o-mini' });
    const reason: unknown = expect.stringContaining('Context metadata');
    expect(await service.get('action_messages')).toMatchObject({ from: 'env', resolved: { model: 'openai/gpt-4o-mini' }, fallback: { role: 'metadata', reason } });
    expect(await service.isSet('action_messages')).toBe(true);
    await service.set({ role: 'action_messages', model: { model: 'gpt-4o' } }, ADMIN);
    expect(await service.resolve('action_messages')).toEqual({ model: 'gpt-4o', provider: 'openai' });
  });

  it('take the metadata model from FNLOOM_METADATA_MODEL, and stay off without it or a decide model', async () => {
    const own = await roles({ FNLOOM_DEFAULT_MODEL: 'openai/gpt-4o-mini', FNLOOM_TRANSCRIBE_MODEL: '', FNLOOM_DECIDE_MODEL: 'judge', FNLOOM_METADATA_MODEL: 'gpt-4o' });
    expect(await own.service.get('metadata')).toEqual({ role: 'metadata', from: 'env', choice: { role: 'metadata', model: { model: 'gpt-4o' } }, resolved: { model: 'gpt-4o', provider: 'openai' } });
    const off = await roles({ FNLOOM_DEFAULT_MODEL: 'openai/gpt-4o-mini', FNLOOM_TRANSCRIBE_MODEL: '' });
    expect(await off.service.get('metadata')).toEqual({ role: 'metadata', from: 'none' });
    expect(await off.service.isSet('metadata')).toBe(false);
  });

  it('resolve to nothing when the model can’t be used', async () => {
    const { service } = await roles();
    await service.set({ role: 'speak', model: { model: 'whisper-1' } }, ADMIN);
    expect(await service.resolve('speak')).toBeUndefined();
    expect((await service.get('speak')).resolved).toEqual({ problem: "whisper-1 can't do audio, which speak needs." });
  });

  it('tell the composer how dictation hears: in the browser, through a model that resolves, or not at all', async () => {
    const { service } = await roles();
    // never set: the browser's own speech recognition
    expect(dictationOf(await service.get('dictate'))).toEqual({ engine: 'browser' });
    await service.set({ role: 'dictate', engine: { engine: 'browser' }, language: 'en-GB' }, ADMIN);
    expect(dictationOf(await service.get('dictate'))).toEqual({ engine: 'browser', language: 'en-GB' });
    await service.set({ role: 'dictate', engine: { engine: 'model', model: { model: 'whisper-1' } } }, ADMIN);
    expect(dictationOf(await service.get('dictate'))).toEqual({ engine: 'model' });
    // how the model streams, from the offered models' data
    const offered = [{ id: 'whisper-1', provider: 'openai' as const, transcription: 'live' as const }];
    expect(dictationOf(await service.get('dictate'), offered)).toEqual({ engine: 'model', streaming: 'live' });
    await service.set({ role: 'dictate', engine: { engine: 'model', model: { model: 'tts-1' } } }, ADMIN);
    expect(dictationOf(await service.get('dictate'))).toBeUndefined();
  });

  it('serve a resolved model as provider/model, so a pinned provider answers', () => {
  });
});
