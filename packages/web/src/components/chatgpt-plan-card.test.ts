/** Settings › Account › Your ChatGPT plan: connecting (by itself or pasted), connected, ended, and a hub without it. */
import { CHATGPT_PROVIDER, type ChatGPTPlanView, type ChatGPTSignInStatus } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STORES } from '../state/stores.ts';
import { fakeApi, fakeCaller, fakeStores } from '../test/fakes.ts';
import { findModels, isFree, priceText, servedBy, type ChatModel } from '../chat/logic/models.ts';
import ChatGPTPlanCard from './ChatGPTPlanCard.vue';

const CONNECTED: ChatGPTPlanView = { offered: true, status: 'connected', email: 'ann@example.com', models: ['GPT-6.2 Sol'] };

async function card(first: ChatGPTPlanView) {
  const api = fakeApi();
  const now: { view: ChatGPTPlanView; status: ChatGPTSignInStatus } = { view: first, status: { status: 'waiting' } };
  api.chatgptPlan.view = fakeCaller<'chatgptPlan'>(() => Promise.resolve(now.view));
  api.chatgptPlan.status = fakeCaller<'chatgptSignIn'>(() => Promise.resolve(now.status));
  api.chatgptPlan.finish = fakeCaller<'finishChatgptSignIn'>(() => Promise.resolve(now.status));
  const { stores } = fakeStores({ signedIn: true, api });
  const tab: { opener: unknown; location: { href: string }; close: () => void } = { opener: {}, location: { href: '' }, close: vi.fn() };
  vi.stubGlobal('open', vi.fn(() => tab));
  const wrapper = mount(ChatGPTPlanCard, { global: { provide: { [STORES]: stores } } });
  await flushPromises();
  const by = (id: string) => wrapper.find(`[data-testid="${id}"]`);
  return { now, tab, by, wrapper, cancelled: () => api.chatgptPlan.cancel.calls.map(([input]) => input), paste: async () => { await wrapper.find('form').trigger('submit'); await flushPromises(); } };
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('the ChatGPT plan card', () => {
  it('opens ChatGPT, and hears by itself that it is connected', async () => {
    vi.useFakeTimers();
    const { now, tab, by } = await card({ offered: true, status: 'disconnected', models: [] });
    await by('chatgpt-connect').trigger('click');
    await flushPromises();
    expect(tab.location.href).toContain('https://auth.openai.com');
    expect(tab.opener).toBeNull();
    expect(by('chatgpt-waiting').exists()).toBe(true);
    now.view = CONNECTED;
    now.status = { status: 'connected' };
    await vi.advanceTimersByTimeAsync(2_100);
    await flushPromises();
    expect(by('chatgpt-models').text()).toContain('GPT-6.2 Sol');
    expect(by('chatgpt-usage').attributes('href')).toBe('https://chatgpt.com/settings/usage');
  });

  it('takes the address of the page that could not load, saying why a wrong one is wrong', async () => {
    const { now, by, paste, wrapper } = await card({ offered: true, status: 'disconnected', models: [] });
    await by('chatgpt-connect').trigger('click');
    await flushPromises();
    now.status = { status: 'waiting', problem: 'Copy the whole address' };
    await wrapper.find('input').setValue('hello');
    await paste();
    expect(by('chatgpt-problem').text()).toContain('Copy the whole address');
    now.status = { status: 'connected' };
    now.view = CONNECTED;
    await paste();
    expect(by('chatgpt-disconnect').exists()).toBe(true);
  });

  it('picks up a sign-in that still waits when the page is opened again, and gives it up on Cancel', async () => {
    const { by, wrapper, cancelled } = await card({ offered: true, status: 'disconnected', models: [], waiting: { id: 's9', url: 'https://auth.openai.com/x' } });
    expect(by('chatgpt-link').attributes('href')).toBe('https://auth.openai.com/x');
    await by('chatgpt-cancel').trigger('click');
    await flushPromises();
    expect(cancelled()).toEqual([{ id: 's9' }]);
    expect(wrapper.find('[data-testid="chatgpt-connect"]').exists()).toBe(true);
  });

  it('asks for a new sign-in when the last one ended, and is not there on a hub that doesn\'t offer it', async () => {
    const ended = await card({ offered: true, status: 'expired', email: 'ann@example.com', problem: 'Your ChatGPT sign-in has ended.', models: [] });
    expect(ended.by('chatgpt-ended').text()).toContain('has ended');
    expect(ended.by('chatgpt-other').exists()).toBe(true);
    const without = await card({ offered: false, status: 'disconnected', models: [] });
    expect(without.by('chatgpt-plan-card').exists()).toBe(false);
  });
});

describe('a plan\'s models in the picker', () => {
  it('say whose they are, and aren\'t called free', () => {
    const model: ChatModel = { id: 'gpt-6.2-sol', provider: CHATGPT_PROVIDER, name: 'GPT-6.2 Sol', capabilities: ['chat'], pricing: { input: 0, output: 0 } };
    expect([servedBy(model), priceText(model), isFree(model)]).toEqual(['Your ChatGPT plan', 'Included in your plan', false]);
    expect(findModels([model], { text: '', filters: new Set(['free']), sort: 'name' })).toEqual([]);
  });
});
