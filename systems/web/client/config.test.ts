/**
 * web's config page: a field left out for the machine's setting, the problems to fix, the checks' answers in words,
 * and the page itself: a first run asks for a key (or says the machine has one), the test search sends the key typed
 * (or null for the machine's), and choosing "as the machine says" leaves render out.
 */
import type { Delivery, Infer } from '@fnloom/sdk';
import { SECRET_KEPT } from '@fnloom/sdk/client-ui/state';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { web, type SearchCheck } from '../shared/index.ts';
import { browserOutcome, MACHINE_DEFAULTS, searchOutcome, webProblems, withField, type WebConfig, type WebMachineValue } from './config.ts';
import { fakeWebSystem } from './fakes.ts';
import WebConfigPage from './WebConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

describe('web’s config logic', () => {
  it('leaves a field out for the machine’s setting', () => {
    expect(withField({ render: 'always', timeout: 5_000 }, 'render', undefined)).toEqual({ timeout: 5_000 });
    expect(withField({}, 'tavilyKey', '')).toEqual({});
    expect(withField({}, 'allowPrivate', false)).toEqual({ allowPrivate: false });
  });

  it('asks for a key with no spaces and a page time of a second or more', () => {
    expect(webProblems({ tavilyKey: 'tvly-abc', timeout: 30_000 })).toEqual({});
    expect(webProblems({ tavilyKey: 'tvly abc', timeout: 500 })).toEqual({
      tavilyKey: ['A Tavily key has no spaces in it: copy it again from tavily.com.'], timeout: ['At least a second: pages can’t be read faster than that.'],
    });
  });

  it('says how a test search and the browser check went', () => {
    expect(searchOutcome({ ok: true, source: 'machine', results: 1, first: 'fnloom' })).toMatchObject({ ok: true, title: 'Search works, with the key set on the machine' });
    expect(searchOutcome({ ok: false, source: 'none', results: 0, problem: 'No Tavily key' })).toMatchObject({ status: 'needs-sign-in' });
    expect(searchOutcome({ ok: false, source: 'config', results: 0, problem: 'Unauthorized' })).toMatchObject({ ok: false, title: 'Tavily refused this key' });
    expect(browserOutcome({ ok: true, took: 1_250, chrome: 'chrome' }).detail).toContain('1.3 s');
    expect(browserOutcome({ ok: false, took: 10, chrome: 'chrome', problem: 'spawn ENOENT' }).detail).toContain('WEB_CHROME');
    expect(webProblems({ tavilyKey: SECRET_KEPT })).toEqual({});
  });
});

/** A delivery already answered with `value`. */
function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

/** The page with a fake system whose machine says `machine`, recording each `change`. */
function page(config: WebConfig | undefined, machine: WebMachineValue = MACHINE_DEFAULTS) {
  const changes: WebConfig[] = [];
  const testSearch = vi.fn((_input: { key: string | null }) => answered<Infer<typeof SearchCheck>>({ ok: true, source: 'config', results: 1, first: 'fnloom' }));
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'web', page: 'config' });
  const fake = fakeWebSystem().system;
  const system = { ...fake, send: { ...fake.send, test_search: testSearch, machine: () => answered(machine) } };
  const wrapper = mount(WebConfigPage, {
    props: {
      config, type: web.defs.config, validate: () => Promise.resolve([]), system,
      change: (value: WebConfig) => { changes.push(value); void wrapper.setProps({ config: value }); },
    },
    global: { provide },
  });
  return { wrapper, changes, testSearch };
}

describe('web’s config page', () => {
  it('asks a first run for a key, or says the machine has one', async () => {
    const bare = page(undefined);
    await flushPromises();
    expect(bare.wrapper.find('[data-testid="config-start"]').text()).toContain('add a search key');
    const { wrapper } = page(undefined, { ...MACHINE_DEFAULTS, searchKey: true });
    await flushPromises();
    expect(wrapper.find('[data-testid="config-start"]').text()).toContain('web works as it is');
    expect(wrapper.find('[data-testid="web-key-state"]').text()).toBe('The machine’s key');
  });

  it('tests a search with the kept key, or null for the machine’s', async () => {
    const kept = page({ tavilyKey: SECRET_KEPT });
    await flushPromises();
    await kept.wrapper.find('[data-testid="web-test-search"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(kept.testSearch).toHaveBeenCalledWith({ key: SECRET_KEPT });
    expect(kept.wrapper.find('[data-testid="config-check-outcome"]').text()).toContain('Search works, with this key');
    const none = page({});
    await flushPromises();
    await none.wrapper.find('[data-testid="web-test-search"] [data-testid="config-check-run"]').trigger('click');
    expect(none.testSearch).toHaveBeenCalledWith({ key: null });
  });

  it('leaves render out to follow the machine', async () => {
    const { wrapper, changes } = page({ render: 'never' });
    await flushPromises();
    await wrapper.find('[data-choice="machine"] input').setValue(true);
    expect(changes.at(-1)).toEqual({});
    await wrapper.find('[data-testid="web-allow-private"] input[type="checkbox"]').setValue(true);
    expect(changes.at(-1)).toEqual({ allowPrivate: true });
  });
});
