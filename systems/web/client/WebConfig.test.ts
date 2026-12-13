/**
 * web's config page beyond the first run: the key typed in, the browser check, the Chrome the machine sets, the size
 * and time limits under Advanced (each kept in its own units), and the note shown when the machine can't be read.
 */
import type { Delivery, Infer } from '@fnloom/sdk';
import { fakeHost, fakeHub } from '@fnloom/sdk/client-ui/testing';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { web, type BrowserCheck } from '../shared/index.ts';
import { MACHINE_DEFAULTS, type WebConfig, type WebMachineValue } from './config.ts';
import { fakeWebSystem } from './fakes.ts';
import WebConfigPage from './WebConfig.vue';

afterEach(() => { document.body.innerHTML = ''; });

function answered<R>(value: R): Delivery<R> {
  return { id: undefined, status: 'done', result: Promise.resolve(value) };
}

/** The page over a fake system; `machine` undefined leaves the fake's own (which can't be read). */
function page(config: WebConfig | undefined, machine?: WebMachineValue) {
  const changes: WebConfig[] = [];
  const checkBrowser = vi.fn(() => answered<Infer<typeof BrowserCheck>>({ ok: true, took: 900, chrome: '/opt/chrome' }));
  const { provide } = fakeHost({ hub: fakeHub({}).hub, system: 'web', page: 'config' });
  const fake = fakeWebSystem().system;
  const system = { ...fake, send: { ...fake.send, check_browser: checkBrowser, ...(machine === undefined ? {} : { machine: () => answered(machine) }) } };
  const wrapper = mount(WebConfigPage, {
    props: {
      config, type: web.defs.config, validate: () => Promise.resolve([]), system,
      change: (value: WebConfig) => { changes.push(value); void wrapper.setProps({ config: value }); },
    },
    global: { provide },
  });
  return { wrapper, changes, checkBrowser };
}

describe('web’s config page', () => {
  it('keeps a typed key, and says the page has its own', async () => {
    const { wrapper, changes } = page({}, MACHINE_DEFAULTS);
    await flushPromises();
    await wrapper.find('[data-testid="web-tavily-key"] input').setValue('tvly-mine');
    expect(changes.at(-1)).toEqual({ tavilyKey: 'tvly-mine' });
    await flushPromises();
    expect(wrapper.find('[data-testid="web-key-state"]').text()).toBe('Its own key');
  });

  it('checks the browser, and shows the Chrome the machine sets or the one puppeteer installed', async () => {
    const set = page({}, { ...MACHINE_DEFAULTS, chrome: '/opt/chrome' });
    await flushPromises();
    expect(set.wrapper.find('[data-testid="web-chrome"] code').text()).toBe('/opt/chrome');
    await set.wrapper.find('[data-testid="web-check-browser"] [data-testid="config-check-run"]').trigger('click');
    await flushPromises();
    expect(set.checkBrowser).toHaveBeenCalledWith({});
    expect(set.wrapper.find('[data-testid="web-check-browser"] [data-testid="config-check-outcome"]').text()).toContain('0.9 s');
    const bundled = page({}, { ...MACHINE_DEFAULTS, chrome: null });
    await flushPromises();
    expect(bundled.wrapper.find('[data-testid="web-chrome"]').text()).toContain('The one puppeteer installed');
  });

  it('opens Advanced when a limit is set, and keeps each limit typed in its unit', async () => {
    const { wrapper, changes } = page({ maxBytes: 2_000_000, timeout: 5_000 }, MACHINE_DEFAULTS);
    await flushPromises();
    const size = wrapper.find<HTMLInputElement>('[data-testid="web-max-bytes"] input');
    const time = wrapper.find<HTMLInputElement>('[data-testid="web-timeout"] input');
    const sizeFactor = 2_000_000 / Number(size.element.value);
    const timeFactor = 5_000 / Number(time.element.value);
    await size.setValue('4');
    expect(changes.at(-1)).toEqual({ maxBytes: 4 * sizeFactor, timeout: 5_000 });
    await time.setValue('10');
    expect(changes.at(-1)).toEqual({ maxBytes: 4 * sizeFactor, timeout: 10 * timeFactor });
    await time.setValue('');
    expect(changes.at(-1)).toEqual({ maxBytes: 4 * sizeFactor });
  });

  it('keeps Advanced shut with no limits set until it is opened', async () => {
    const { wrapper } = page({}, MACHINE_DEFAULTS);
    await flushPromises();
    expect(wrapper.find('[data-testid="web-max-bytes"]').exists()).toBe(false);
    await wrapper.find('[data-testid="config-advanced-toggle"]').trigger('click');
    expect(wrapper.find('[data-testid="web-max-bytes"]').exists()).toBe(true);
  });

  it('says when the machine’s own settings can’t be read', async () => {
    const { wrapper } = page({});
    await flushPromises();
    expect(wrapper.find('[data-testid="web-machine-unread"]').exists()).toBe(true);
    const read = page({}, MACHINE_DEFAULTS);
    await flushPromises();
    expect(read.wrapper.find('[data-testid="web-machine-unread"]').exists()).toBe(false);
  });
});
