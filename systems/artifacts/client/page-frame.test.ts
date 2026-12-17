/**
 * The frame a page artifact runs in: sandboxed to scripts only (never the app's origin), its policy first in the
 * page's head and on the frame, no permissions, no channel to the app (no message listener, nothing posted), heights to
 * pick, and Reload drawing it afresh.
 */
import { APP_COMPONENTS, type SharedComponents } from '@fnloom/sdk';
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, type Component } from 'vue';
import { PAGE_CSP, PAGE_CSP_META } from '../shared/sandbox.ts';
import PageFrame from './PageFrame.vue';

afterEach(() => { vi.restoreAllMocks(); });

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
  it('runs the page sandboxed to scripts only, with the policy first in its head and on the frame', () => {
    const wrapper = mount(PageFrame, { props: { html: PAGE, title: 'Tip app' } });
    const frame = wrapper.get('[data-testid="page-frame-iframe"]');
    expect(frame.attributes('sandbox')).toBe('allow-scripts');
    expect(frame.attributes('sandbox')).not.toContain('allow-same-origin');
    expect(frame.attributes('csp')).toBe(PAGE_CSP);
    expect(frame.attributes('allow')).toBe('');
    expect(frame.attributes('referrerpolicy')).toBe('no-referrer');
    expect(frame.attributes('title')).toBe('Tip app');
    const srcdoc = frame.attributes('srcdoc') ?? '';
    expect(srcdoc.startsWith(`<!doctype html><html><head>${PAGE_CSP_META}<title>App</title>`)).toBe(true);
  });

  it('opens no channel to the app: no message listener, nothing posted', () => {
    const listen = vi.spyOn(window, 'addEventListener');
    const post = vi.spyOn(window, 'postMessage');
    const wrapper = mount(PageFrame, { props: { html: PAGE } });
    void wrapper.get('[data-testid="page-frame-reload"]').trigger('click');
    expect(listen.mock.calls.filter(([type]) => type === 'message')).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });

  it('picks a height and reloads the page as a new frame, with plain buttons', async () => {
    const wrapper = mount(PageFrame, { props: { html: PAGE } });
    const first = wrapper.get('iframe').element;
    await wrapper.get('[data-testid="page-frame-height-l"]').trigger('click');
    expect(wrapper.classes()).toContain('h-l');
    await wrapper.get('[data-testid="page-frame-reload"]').trigger('click');
    expect(wrapper.get('iframe').element).not.toBe(first);
    expect(wrapper.get('[data-testid="page-frame-height-l"]').attributes('aria-pressed')).toBe('true');
  });

  it('uses the app\'s buttons when given, and only Reload when compact', async () => {
    const wrapper = mount(PageFrame, { props: { html: PAGE }, global: { provide: { [APP_COMPONENTS]: components } } });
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
