/**
 * The frame a page artifact runs in: the hub's sandbox page, sandboxed to scripts only (never the app's origin), its
 * policy first in the page's head and on the frame, no permissions; the page posted into it once, on its first load,
 * and nothing ever listened for; a page that leaves its frame started again, or closed when it left at once; an older
 * hub's page as `srcdoc`; heights to pick, and Reload drawing it afresh. What a browser makes of it is checked in
 * `e2e/sandbox-page.browser.test.ts`.
 */
import { APP_COMPONENTS, type SharedComponents } from '@fnloom/sdk';
import { SANDBOX_PAGE_PATH } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, type Component } from 'vue';
import { PAGE_CSP, PAGE_CSP_META } from '../shared/sandbox.ts';
import PageFrame from './PageFrame.vue';
import { forgetSandboxPage } from './sandbox-page.ts';

/** Answer the app's question whether the hub serves the sandbox page. */
function hubServes(policy: string): ReturnType<typeof vi.fn> {
  forgetSandboxPage();
  const ask = vi.fn(() => Promise.resolve(new Response(null, { headers: { 'content-security-policy': policy } })));
  vi.stubGlobal('fetch', ask);
  return ask;
}
beforeEach(() => { hubServes(`${PAGE_CSP}; sandbox allow-scripts; frame-ancestors 'self'`); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const mountPage = (html: string) => mount(PageFrame, { props: { html } });

/** A frame with its window's `postMessage` watched, whose loads are fired by hand. */
async function shown(html: string): Promise<{ wrapper: ReturnType<typeof mountPage>; post: () => ReturnType<typeof vi.fn>; load: () => Promise<void> }> {
  const wrapper = mountPage(html);
  await flushPromises();
  const posts = new WeakMap<Element, ReturnType<typeof vi.fn>>();
  const post = (): ReturnType<typeof vi.fn> => {
    const frame = wrapper.get('iframe').element;
    const known = posts.get(frame);
    if (known !== undefined) { return known; }
    const made = vi.fn();
    Object.defineProperty(frame, 'contentWindow', { value: { postMessage: made } });
    posts.set(frame, made);
    return made;
  };
  return { wrapper, post, load: async () => { post(); await wrapper.get('iframe').trigger('load'); } };
}

const PAGE = '<!doctype html><html><head><title>App</title></head><body><button onclick="n++">+</button><script>let n = 0;</script></body></html>';

/** The app's button, as far as the frame uses it. */
const Button = defineComponent({ props: ['icon', 'size', 'variant'], emits: ['click'], setup(_, { slots, emit }) { return () => h('button', { onClick: () => { emit('click'); } }, slots['default']?.()); } });

/** A stand-in for an app component that draws its slot. */
const slot = (tag: string): Component => defineComponent({ setup(_, { slots }) { return () => h(tag, slots['default']?.()); } });
const components: SharedComponents = {
  Frame: slot('main'), LoadState: slot('section'), Icon: slot('i'), Badge: slot('em'), Input: slot('input'), Markdown: slot('div'), Empty: slot('div'), Reasoning: slot('div'),
  Typing: slot('div'), ResourceViewer: slot('div'), ValueEditor: slot('div'), DataView: slot('div'), Select: slot('div'), Textarea: slot('div'), Dialog: slot('div'), Popover: slot('div'), Form: slot('div'),
  Banner: slot('div'), Skeleton: slot('div'), Approval: slot('div'), Conversation: slot('div'), Composer: slot('div'), Image: slot('span'), ImageMarkup: slot('div'), RecordPicker: slot('div'), Events: slot('div'), Sharing: slot('div'), Button, FnPill: slot('span'),
};

describe('PageFrame', () => {
  it('frames the hub\'s sandbox page, sandboxed to scripts only, with the policy on the frame', async () => {
    const wrapper = mount(PageFrame, { props: { html: PAGE, title: 'Tip app' } });
    expect(wrapper.find('iframe').exists()).toBe(false);
    await flushPromises();
    const frame = wrapper.get('[data-testid="page-frame-iframe"]');
    expect(frame.attributes()).toMatchObject({ src: SANDBOX_PAGE_PATH, sandbox: 'allow-scripts', csp: PAGE_CSP, allow: '', referrerpolicy: 'no-referrer', title: 'Tip app' });
    expect(frame.attributes('srcdoc')).toBeUndefined();
  });

  it('sends the page once, on the first load, with the policy first in its head, and listens for nothing', async () => {
    const listen = vi.spyOn(window, 'addEventListener');
    const { post, load } = await shown(PAGE);
    expect(post()).not.toHaveBeenCalled();
    await load();
    expect(post().mock.calls).toEqual([[`<!doctype html><html><head>${PAGE_CSP_META}${PAGE.slice(PAGE.indexOf('<title>'))}`, '*']]);
    await load();
    expect(post()).toHaveBeenCalledTimes(1);
    expect(listen.mock.calls.filter(([type]) => type === 'message')).toEqual([]);
  });

  it('starts a page that leaves its frame again in a new one, and posts nothing into what it left for', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { wrapper, post, load } = await shown(PAGE);
    await load();
    await load();
    const first = wrapper.get('iframe').element;
    const posted = post();
    vi.advanceTimersByTime(5_000);
    await load();
    expect(posted).toHaveBeenCalledTimes(1);
    expect(wrapper.get('iframe').element).not.toBe(first);
    await load();
    expect(post()).toHaveBeenCalledTimes(1);
  });

  it('closes a page that leaves as soon as it starts, until Reload', async () => {
    const { wrapper, load } = await shown(PAGE);
    for (let i = 0; i < 3; i += 1) { await load(); }
    expect(wrapper.find('iframe').exists()).toBe(false);
    expect(wrapper.get('[data-testid="page-frame-left"]').text()).toContain('Reload');
    await wrapper.get('[data-testid="page-frame-reload"]').trigger('click');
    expect(wrapper.find('iframe').exists()).toBe(true);
  });

  it('draws changed HTML in a new frame', async () => {
    const { wrapper, post, load } = await shown(PAGE);
    await load();
    const first = wrapper.get('iframe').element;
    await wrapper.setProps({ html: '<p>Changed</p>' });
    expect(wrapper.get('iframe').element).not.toBe(first);
    await load();
    expect(post().mock.calls[0]?.[0]).toContain('<p>Changed</p>');
  });

  it('shows the page as srcdoc, and says so, when an older hub has no sandbox page', async () => {
    const ask = hubServes("default-src 'self'; script-src 'self'");
    const wrapper = mount(PageFrame, { props: { html: PAGE } });
    mount(PageFrame, { props: { html: PAGE } });
    await flushPromises();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(wrapper.get('iframe').attributes('srcdoc')).toContain(PAGE_CSP_META);
    expect(wrapper.get('iframe').attributes('sandbox')).toBe('allow-scripts');
    expect(wrapper.text()).toContain('without its scripts');
  });

  it('picks a height and reloads the page as a new frame, with plain buttons', async () => {
    const { wrapper } = await shown(PAGE);
    const first = wrapper.get('iframe').element;
    await wrapper.get('[data-testid="page-frame-height-l"]').trigger('click');
    expect(wrapper.classes()).toContain('h-l');
    await wrapper.get('[data-testid="page-frame-reload"]').trigger('click');
    expect(wrapper.get('iframe').element).not.toBe(first);
    expect(wrapper.get('[data-testid="page-frame-height-l"]').attributes('aria-pressed')).toBe('true');
  });

  it('uses the app\'s buttons when given, and only Reload when compact', async () => {
    const wrapper = mount(PageFrame, { props: { html: PAGE }, global: { provide: { [APP_COMPONENTS]: components } } });
    await flushPromises();
    await wrapper.get('[data-testid="page-frame-height-s"]').trigger('click');
    expect(wrapper.classes()).toContain('h-s');
    const first = wrapper.get('iframe').element;
    await wrapper.get('[data-testid="page-frame-reload"]').trigger('click');
    expect(wrapper.get('iframe').element).not.toBe(first);
    const compact = mount(PageFrame, { props: { html: PAGE, compact: true } });
    expect(compact.classes()).toContain('h-s');
    expect(compact.find('[data-testid="page-frame-height-m"]').exists()).toBe(false);
    expect(compact.find('[data-testid="page-frame-reload"]').exists()).toBe(true);
  });
});
