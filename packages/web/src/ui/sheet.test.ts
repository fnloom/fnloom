import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import UiSheet from './UiSheet.vue';
import { sheetAfterDrag, sheetThreshold, watchBack } from './sheet.ts';

describe('sheetAfterDrag', () => {
  it('goes full on a drag up, closes or shrinks on a drag down, and springs back from a short one', () => {
    const screen = 800;
    const step = sheetThreshold(screen);
    expect(step).toBe(96);
    expect(sheetAfterDrag('half', -step, screen)).toBe('full');
    expect(sheetAfterDrag('half', -step + 1, screen)).toBe('half');
    expect(sheetAfterDrag('half', step, screen)).toBe('closed');
    expect(sheetAfterDrag('full', step, screen)).toBe('half');
    expect(sheetAfterDrag('full', 400, screen)).toBe('closed');
    expect(sheetAfterDrag('full', -300, screen)).toBe('full');
    expect(sheetThreshold(300)).toBe(56);
  });
});

describe('watchBack', () => {
  it("closes on the device's Back through a CloseWatcher, and does nothing where there is none", () => {
    const made: Array<{ onclose: (() => void) | null; destroy: () => void }> = [];
    class FakeWatcher { onclose: (() => void) | null = null; destroy = vi.fn(); constructor() { made.push(this); } }
    const back = vi.fn();
    const stop = watchBack(back, { CloseWatcher: FakeWatcher });
    made[0]?.onclose?.();
    expect(back).toHaveBeenCalledTimes(1);
    const stopAgain = watchBack(back, { CloseWatcher: FakeWatcher });
    stopAgain();
    expect(made[1]?.destroy).toHaveBeenCalled();
    stop();
    expect(() => { watchBack(back, {})(); }).not.toThrow();
  });
});

describe('UiSheet', () => {
  function host() {
    const open = ref(true);
    const Host = defineComponent(() => () => h(UiSheet, { open: open.value, 'onUpdate:open': (value: boolean) => { open.value = value; }, title: 'Calls', 'data-testid': 'sheet' }, () => h('p', 'body')));
    return { open, wrapper: mount(Host, { attachTo: document.body }) };
  }
  const panel = (): HTMLElement | null => document.querySelector('[data-testid=sheet]');

  it('is a labelled modal dialog, part of the way up, that its handle takes to full screen and back from the keyboard', async () => {
    const { wrapper } = host();
    await flushPromises();
    expect(panel()?.getAttribute('role')).toBe('dialog');
    expect(panel()?.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(panel()?.getAttribute('aria-labelledby') ?? '')?.textContent).toBe('Calls');
    expect(panel()?.classList.contains('full')).toBe(false);
    const grab = (): HTMLButtonElement | null | undefined => panel()?.querySelector<HTMLButtonElement>('[data-testid=sheet-grab]');
    expect(grab()?.getAttribute('aria-expanded')).toBe('false');
    // Enter or Space on the handle is a click with no pointer (detail 0)
    grab()?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    await flushPromises();
    expect(panel()?.classList.contains('full')).toBe(true);
    expect(grab()?.getAttribute('aria-label')).toBe('Shrink the sheet');
    grab()?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    await flushPromises();
    expect(panel()?.classList.contains('full')).toBe(false);
    wrapper.unmount();
  });

  it('follows a drag on its handle: up to full screen, then down to close', async () => {
    const { open, wrapper } = host();
    await flushPromises();
    const head = (): Element | null | undefined => panel()?.querySelector('header');
    const drag = async (from: number, to: number): Promise<void> => {
      const at = (type: string, y: number) => { const event = new MouseEvent(type, { bubbles: true, clientY: y, button: 0 }); Object.defineProperty(event, 'pointerId', { value: 1 }); return event; };
      head()?.querySelector('[data-testid=sheet-grab]')?.dispatchEvent(at('pointerdown', from));
      head()?.dispatchEvent(at('pointermove', to));
      head()?.dispatchEvent(at('pointerup', to));
      await flushPromises();
    };
    await drag(600, 300);
    expect(panel()?.classList.contains('full')).toBe(true);
    await drag(100, 120);
    expect(panel()?.classList.contains('full')).toBe(true);
    await drag(100, 600);
    expect(open.value).toBe(false);
    wrapper.unmount();
  });

  it('closes on Escape and on its close button', async () => {
    const { open, wrapper } = host();
    await flushPromises();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(open.value).toBe(false);
    open.value = true;
    await flushPromises();
    panel()?.querySelector<HTMLButtonElement>('[data-testid=sheet-close]')?.click();
    await flushPromises();
    expect(open.value).toBe(false);
    wrapper.unmount();
  });
});
