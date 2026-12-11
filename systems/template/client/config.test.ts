// @vitest-environment happy-dom
/**
 * The config page: its own problems (pure, so tested without drawing), and the page mounted with the SDK's fake host
 * (`@fnloom/sdk/client-ui/testing`): a first run says where to start, a typed field is handed back with `change`, and
 * Test connection sends the config action. Keep these passing as the page grows. The page draws in happy-dom (the line
 * above), so `harness test` runs it as the app's own tests do.
 */
import type { Delivery, SystemClient } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { template } from '../shared/index.ts';
import ConfigForm from './ConfigForm.vue';
import { templateProblems, withField, type TemplateConfig } from './config.ts';

afterEach(() => { document.body.innerHTML = ''; });

describe('the config page’s logic', () => {
  it('asks for a full address, and leaves a blank field out', () => {
    expect(templateProblems({})).toEqual({});
    expect(templateProblems({ url: 'service.example.com' })).toEqual({ url: ['Give the full address, starting with https://.'] });
    expect(withField({ url: 'https://a.example' }, 'url', ' ')).toEqual({});
  });
});

describe('the config page', () => {
  it('starts a first run, hands a typed address back and tests it', async () => {
    const changes: TemplateConfig[] = [];
    const answer: Delivery<{ ok: boolean; detail: string }> = { id: undefined, status: 'done', result: Promise.resolve({ ok: true, detail: 'The address looks right.' }) };
    const testConnection = vi.fn((_input: { url: string; token: string | null }) => answer);
    const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'template', page: 'config' });
    // the template declares no fns yet, so `run` is empty; once it has some, give each a stand-in here
    const system: SystemClient<(typeof template)['defs']> = { online: true, send: { test_connection: testConnection }, run: {} };
    const wrapper = mount(ConfigForm, {
      props: { config: undefined, type: template.defs.config, validate: () => Promise.resolve([]), system, change: (value: TemplateConfig) => { changes.push(value); void wrapper.setProps({ config: value }); } },
      global: { provide },
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').exists()).toBe(true);
    await wrapper.find('[data-testid="template-url"] input').setValue('https://service.example.com');
    expect(changes.at(-1)).toEqual({ url: 'https://service.example.com' });
    await wrapper.find('[data-testid="template-test"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(testConnection).toHaveBeenCalledWith({ url: 'https://service.example.com', token: null });
  });
});
