import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref, type Ref } from 'vue';
import { useLive } from './live.ts';

let visibility: DocumentVisibilityState = 'visible';
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
function setVisibility(state: DocumentVisibilityState): void {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
}

/** A page that keeps itself live, counting its refreshes. */
function page(active?: Ref<boolean>) {
  const refresh = vi.fn();
  const view = mount(defineComponent({ setup() { useLive(refresh, 1_000, active === undefined ? undefined : () => active.value); return () => h('div'); } }));
  return { refresh, view };
}

afterEach(() => { vi.useRealTimers(); visibility = 'visible'; });

describe('useLive', () => {
  it('refreshes on its interval while the page is in view, not while hidden, and once on coming back', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { refresh, view } = page();
    vi.advanceTimersByTime(3_000);
    expect(refresh).toHaveBeenCalledTimes(3);
    setVisibility('hidden');
    vi.advanceTimersByTime(5_000);
    expect(refresh).toHaveBeenCalledTimes(3);
    setVisibility('visible');
    expect(refresh).toHaveBeenCalledTimes(4);
    view.unmount();
    vi.advanceTimersByTime(5_000);
    setVisibility('hidden');
    setVisibility('visible');
    expect(refresh).toHaveBeenCalledTimes(4);
  });

  it('runs its timer only while active, and asks nothing at once when it turns active', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const active = ref(false);
    const { refresh, view } = page(active);
    vi.advanceTimersByTime(3_000);
    setVisibility('hidden');
    setVisibility('visible');
    expect(refresh).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    active.value = true;
    await nextTick();
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    active.value = false;
    await nextTick();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(2_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    view.unmount();
  });
});
