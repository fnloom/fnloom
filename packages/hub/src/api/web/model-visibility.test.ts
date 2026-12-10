/**
 * The model-visibility setting over the web API: everyone signed in reads it (with whether they see model names), only
 * an admin sets it; the rule itself (`showsModels`), which models route themselves, and OpenRouter saying which model
 * answered a routed call.
 */
import type { Chunk } from '@aeye/core';
import { ActorId, mintId, routesItself, showsModels, type Tokens } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { routedModel } from '../../execution/ai.ts';
import { ServedOpenRouterProvider } from '../../execution/providers.ts';
import { ScryptHasher } from '../hash.ts';
import { rig, severalPeople, testSettings, webRig } from '../testing/rig.ts';

describe('who sees model names', () => {
  const ana = ActorId.parse(mintId('actor'));
  const team = ActorId.parse(mintId('actor'));
  it('lets admins always see them, and others by the setting and their groups', () => {
    const member = { id: ana, role: 'member' };
    expect(showsModels({ who: 'everyone', except: [] }, member)).toBe(true);
    expect(showsModels({ who: 'admins', except: [] }, member)).toBe(false);
    expect(showsModels({ who: 'admins', except: [] }, { id: ana, role: 'admin' })).toBe(true);
    expect(showsModels({ who: 'except', except: [ana] }, member)).toBe(false);
    expect(showsModels({ who: 'except', except: [team] }, member)).toBe(true);
    expect(showsModels({ who: 'except', except: [team] }, member, new Set([team]))).toBe(false);
    // `except` counts only for its own choice
    expect(showsModels({ who: 'everyone', except: [ana] }, member)).toBe(true);
  });

  it('knows a router from a model, and keeps the model a router picked', () => {
    expect(['openrouter/auto', 'auto', 'openrouter/free'].map(routesItself)).toEqual([true, true, true]);
    expect(['anthropic/claude-sonnet-4.5', 'gpt-5'].map(routesItself)).toEqual([false, false]);
    expect(routedModel('openrouter/auto', { model: 'nvidia/nemotron:free' })).toBe('nvidia/nemotron:free');
    expect(routedModel('openrouter/auto', { model: 'openrouter/auto' })).toBeUndefined();
    // a model that isn't a router keeps its own name, whatever dated variant the provider says served it
    expect(routedModel('anthropic/claude-sonnet-4.5', { model: 'anthropic/claude-4.5-sonnet-20250929' })).toBeUndefined();
  });

  it('reads the model OpenRouter served from each streamed chunk', () => {
    /** The provider, opened up to call its chunk hook the way its stream does. */
    class Opened extends ServedOpenRouterProvider {
      augment(raw: Parameters<ServedOpenRouterProvider['augmentChatChunk']>[0], chunk: Chunk): void { this.augmentChatChunk(raw, chunk, { apiKey: 'test' }); }
    }
    const chunk: Chunk = {};
    new Opened({ apiKey: 'test' }).augment({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'nvidia/nemotron:free', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] }, chunk);
    expect(chunk.model).toBe('nvidia/nemotron:free');
  });
});

describe('the model-visibility endpoints', () => {
  it('shows everyone by default, lets an admin show admins only, and refuses a member setting it', async () => {
    const r = await rig({}, testSettings(), { capabilities: severalPeople() });
    const web = await webRig(r);
    const admin = web.as(await web.admin());
    const id = mintId('actor');
    await r.store.table('actors').insert({ id, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
    await r.store.table('credentials').insert({ user: id, kind: 'password', secretHash: await new ScryptHasher(10).hash('member password'), createdAt: 1 });
    const member: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });

    expect(await web.client.call('modelVisibility', {}, web.as(member))).toEqual({ value: { who: 'everyone', except: [] }, shown: true });
    await expect(web.client.call('setModelVisibility', { value: { who: 'admins', except: [] } }, web.as(member))).rejects.toMatchObject({ status: 403 });
    const set = await web.client.call('setModelVisibility', { value: { who: 'admins', except: [] } }, admin);
    expect(set).toMatchObject({ value: { who: 'admins', except: [] }, shown: true });
    expect(set.setBy).toBeTypeOf('string');
    expect(await web.client.call('modelVisibility', {}, web.as(member))).toMatchObject({ value: { who: 'admins' }, shown: false });
    expect(await r.store.table('hubOptions').get('modelVisibility')).toMatchObject({ key: 'modelVisibility', value: { who: 'admins', except: [] } });
  });
});
