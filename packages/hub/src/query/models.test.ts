/**
 * The models list (Admin › Models › Models): every model the providers offer once, with the roles it fills, searched,
 * filtered by provider, ability, price band, context and whether the chat's picker offers it, sorted and paged; admins only.
 */
import { ApiError } from '@ayepi/core';
import { IDS, priceBand, type ModelInfo, type ModelRoleView, type UserView } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { FixtureCatalog } from '../chat/testing.ts';
import { openScope } from '../access/index.ts';
import { NO_FN_SEARCH } from '../index/testing.ts';
import { testStore } from '../testing.ts';
import { queryEnv } from './env.ts';
import { HubQuery } from './service.ts';
import { listSources } from './sources.ts';

const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

const admin: Pick<UserView, 'id' | 'role'> = { id: IDS.actor.parse('act_admin'), role: 'admin' };
const member: Pick<UserView, 'id' | 'role'> = { id: IDS.actor.parse('act_member'), role: 'member' };

const model = (id: string, fields: Partial<ModelInfo> = {}): ModelInfo => ({ id, provider: 'openrouter', name: id, capabilities: ['chat'], ...fields });
const MODELS: ModelInfo[] = [
  model('cheap/chat', { pricing: { input: 0.1, output: 0.4 }, contextWindow: 32_000, capabilities: ['chat', 'tools'] }),
  model('cheap/chat', { pricing: { input: 0.1, output: 0.4 } }),
  model('big/reasoner', { provider: 'anthropic', pricing: { input: 5, output: 25 }, contextWindow: 1_000_000, capabilities: ['chat', 'tools', 'reasoning'] }),
  model('free/one:free', { contextWindow: 8_000 }),
  model('embed/small', { provider: 'openai', capabilities: ['embedding'], pricing: { input: 0.02, output: 0 } }),
  model('old/one', { deprecated: true, pricing: { input: 1, output: 2 } }),
  model('batch/one', { batchOnly: true }),
  model('kept/one', { blocked: 'It keeps what it is sent, and zero data retention is required.', capabilities: ['chat', 'tools'] }),
  model('rank/one', { provider: 'openai', capabilities: ['chat', 'rerank'] }),
];
const ROLES: ModelRoleView[] = [{ role: 'chat', from: 'setting', resolved: { model: 'big/reasoner', provider: 'anthropic' } }, { role: 'decide', from: 'none' }];

async function rig() {
  const store = await testStore();
  const lists = new HubQuery(listSources({
    store, catalog: new FixtureCatalog(), access: { scope: (actor) => Promise.resolve(openScope(actor)) }, fns: NO_FN_SEARCH,
    execution: { llm: { models: () => Promise.resolve(MODELS) } }, models: { roles: { list: () => Promise.resolve(ROLES) } },
  }, queryEnv.parse()));
  return lists;
}

describe('the models list', () => {
  it('lists each live model once, with the roles it fills, leaving out the deprecated unless asked', async () => {
    const lists = await rig();
    const page = await lists.page('models', {}, admin);
    expect(page.items.map((m) => m.id)).toEqual(['big/reasoner', 'cheap/chat', 'embed/small', 'free/one:free', 'kept/one', 'rank/one']);
    expect((await lists.page('models', { includeDeprecated: true }, admin)).items.map((m) => m.id)).toEqual(['big/reasoner', 'cheap/chat', 'embed/small', 'free/one:free', 'kept/one', 'old/one', 'rank/one']);
    // a filter on Deprecated asks for them too
    expect((await lists.page('models', { filters: [{ field: 'deprecated', op: 'is', value: true }] }, admin)).items.map((m) => m.id)).toEqual(['old/one']);
    expect((await lists.page('models', { filters: [{ field: 'deprecated', op: 'is', value: false }] }, admin)).items.map((m) => m.id)).not.toContain('old/one');
    expect(page.items.find((m) => m.id === 'big/reasoner')?.roles).toEqual(['chat']);
  });

  it('filters by provider, ability, price band, context and whether the chat’s picker offers a model, and sorts and pages', async () => {
    const lists = await rig();
    const ids = async (query: Parameters<typeof lists.page>[1]) => (await lists.page('models', query, admin)).items.map((m) => m.id);
    expect(await ids({ filters: [{ field: 'provider', op: 'is', value: 'anthropic' }] })).toEqual(['big/reasoner']);
    expect(await ids({ filters: [{ field: 'can', op: 'is', value: 'embedding' }] })).toEqual(['embed/small']);
    expect(await ids({ filters: [{ field: 'band', op: 'is', value: 'free' }] })).toEqual(['free/one:free']);
    expect(await ids({ filters: [{ field: 'context', op: 'gte', value: 100_000 }] })).toEqual(['big/reasoner']);
    // the chat's picker: models that chat and that zero data retention doesn't rule out; a deprecated one only when asked
    expect(await ids({ filters: [{ field: 'inPicker', op: 'is', value: true }] })).toEqual(['big/reasoner', 'cheap/chat', 'free/one:free']);
    expect(await ids({ filters: [{ field: 'inPicker', op: 'is', value: true }], includeDeprecated: true })).toEqual(['big/reasoner', 'cheap/chat', 'free/one:free', 'old/one']);
    expect(await ids({ filters: [{ field: 'inPicker', op: 'is', value: false }] })).toEqual(['embed/small', 'kept/one', 'rank/one']);
    expect(await ids({ filters: [{ field: 'inRole', op: 'is', value: true }] })).toEqual(['big/reasoner']);
    expect(await ids({ text: 'reasoning' })).toEqual(['big/reasoner']);
    expect(await ids({ sort: [{ field: 'input', dir: 'desc' }], limit: 2 })).toEqual(['big/reasoner', 'cheap/chat']);
    const first = await lists.page('models', { limit: 2 }, admin);
    expect((await lists.page('models', { limit: 2, cursor: first.cursor }, admin)).items.map((m) => m.id)).toEqual(['embed/small', 'free/one:free']);
  });

  it('is for admins only', async () => {
    const lists = await rig();
    await expect(lists.page('models', {}, member)).rejects.toSatisfy((e) => e instanceof ApiError && e.status === 403);
  });

  it('puts prices in bands', () => {
    expect(priceBand({ id: 'a:free' })).toBe('free');
    expect(priceBand({ id: 'a' })).toBe('unknown');
    expect(priceBand({ id: 'a', pricing: { input: 0.2, output: 1 } })).toBe('under $0.50');
    expect(priceBand({ id: 'a', pricing: { input: 3, output: 15 } })).toBe('$0.50 to $3');
    expect(priceBand({ id: 'a', pricing: { input: 15, output: 75 } })).toBe('over $3');
  });
});
