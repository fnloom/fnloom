/**
 * The api system's config page: settings left to the machine are dropped from the config, the problems in words, a
 * service check in words, and the page itself: no services says where to start, services are listed with how each
 * signs in, and each is checked through api's config action.
 */
import type { Delivery } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type ServiceSummaryValue } from '../shared/index.ts';
import { apiProblems, serviceOutcome, withLimits, withRedirects, type ApiConfigValue } from './config.ts';
import ApiConfigPage from './ApiConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

const GITHUB: ServiceSummaryValue = { name: 'github', label: 'GitHub', baseUrl: 'https://api.github.com', auth: 'bearer', per: 'person', shared: true, allowPrivate: false };

describe('the api config’s logic', () => {
  it('keeps only what is set', () => {
    expect(withRedirects({}, 3)).toEqual({ maxRedirects: 3 });
    expect(withRedirects({ maxRedirects: 3 }, undefined)).toEqual({});
    expect(withLimits({ maxRedirects: 1 }, { maxCalls: 4 })).toEqual({ maxRedirects: 1, limits: { maxCalls: 4 } });
    expect(withLimits({ limits: { maxCalls: 4 } }, { maxCalls: undefined })).toEqual({});
  });

  it('says its problems and a service check in words', () => {
    expect(apiProblems({ maxRedirects: 30, limits: { timeout: 10 } })).toEqual({ maxRedirects: ['From 0 (follow none) to 20.'], 'limits.timeout': ['Give a run at least a tenth of a second.'] });
    expect(serviceOutcome({ reached: true, status: 401, ms: 80 })).toMatchObject({ ok: true, title: 'It answers in 80 ms, and asks for a sign-in', status: 'needs-sign-in' });
    expect(serviceOutcome({ reached: true, status: 200, ms: 5 })).toMatchObject({ ok: true, title: 'It answers in 5 ms' });
    expect(serviceOutcome({ reached: true, status: 503 })).toMatchObject({ ok: false });
    expect(serviceOutcome({ reached: false, problem: 'nope' })).toEqual({ ok: false, title: 'It couldn’t be reached', detail: 'nope' });
  });
});

function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

function page(config: ApiConfigValue | undefined, services: ServiceSummaryValue[]) {
  const changes: ApiConfigValue[] = [];
  const send = {
    request_defaults: vi.fn((_input: unknown) => answered({ maxRedirects: 7, timeout: 30_000, maxCalls: 50, maxComplexity: 600 })),
    services: vi.fn((_input: unknown) => answered({ items: services, more: false })),
    check_service: vi.fn((_input: { name: string }) => answered({ reached: true, status: 200, ms: 40 })),
  };
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'api', page: 'config' });
  const run = new Proxy({}, { get: () => () => Promise.reject(new Error('no runs here')) });
  const wrapper = mount(ApiConfigPage, {
    props: {
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a stand-in for the system client: the page only sends its checks
      config, type: api.defs.config, validate: () => Promise.resolve([]), system: { online: true, send, run } as never,
      change: (value: ApiConfigValue) => { changes.push(value); void wrapper.setProps({ config: value }); },
    },
    global: { provide },
  });
  return { wrapper, changes, send };
}

describe('the api config page', () => {
  it('says where to start when there are no services', async () => {
    const { wrapper } = page(undefined, []);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('Start here: add the web APIs fnloom may call');
    expect(wrapper.find('[data-testid="api-redirects"]').text()).toContain('7 redirects');
  });

  it('lists the services and checks one', async () => {
    const { wrapper, send } = page({}, [GITHUB]);
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').exists()).toBe(false);
    expect(wrapper.find('[data-service="github"]').text()).toContain('Token, each person’s own');
    await wrapper.find('[data-testid="api-check-github"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(send.check_service).toHaveBeenCalledWith({ name: 'github' });
    expect(wrapper.find('[data-testid="api-check-github"] [data-testid="config-check-outcome"]').text()).toContain('It answers in 40 ms');
  });
});
