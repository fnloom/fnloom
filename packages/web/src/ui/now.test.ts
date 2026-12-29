import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import { runningClocks, useNow } from './now.ts';

const T0 = Date.UTC(2026, 0, 5, 10, 0, 0, 250);

/** A component that shows the clock it asked for. */
const Shows = (every: number) => defineComponent({ setup() { const now = useNow(every); return () => h('span', String(now.value)); } });

let visibility: DocumentVisibilityState = 'visible';
function setVisibility(state: DocumentVisibilityState): void {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
}
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });

afterEach(() => { vi.useRealTimers(); visibility = 'visible'; });

describe('useNow', () => {
  it('shares one timer per interval, ticking on its boundaries, until the last one using it is gone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
    const views = [mount(Shows(1_000)), mount(Shows(1_000)), mount(Shows(30_000))];
    expect(runningClocks()).toBe(2);
    expect(views[0]?.text()).toBe(String(T0));
    // the first tick lands on the next whole second, for every user at once
    vi.advanceTimersByTime(750);
    await nextTick();
    expect(views.slice(0, 2).map((view) => view.text())).toEqual([String(T0 + 750), String(T0 + 750)]);
    expect(views[2]?.text()).toBe(String(T0));
    vi.advanceTimersByTime(1_000);
    await nextTick();
    expect(views[1]?.text()).toBe(String(T0 + 1_750));
    for (const view of views) { view.unmount(); }
    expect(runningClocks()).toBe(0);
  });

  it('stops while the page is hidden and reads the time as soon as it is back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
    const view = mount(Shows(1_000));
    setVisibility('hidden');
    expect(runningClocks()).toBe(0);
    vi.advanceTimersByTime(10_000);
    await nextTick();
    expect(view.text()).toBe(String(T0));
    setVisibility('visible');
    await nextTick();
    expect(view.text()).toBe(String(T0 + 10_000));
    expect(runningClocks()).toBe(1);
    view.unmount();
    expect(runningClocks()).toBe(0);
  });

  it('starts a clock no one used for a while from the time now', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
    mount(Shows(5_000)).unmount();
    vi.setSystemTime(T0 + 3_600_000);
    const view = mount(Shows(5_000));
    expect(view.text()).toBe(String(T0 + 3_600_000));
    view.unmount();
  });
});
