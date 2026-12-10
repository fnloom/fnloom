import { describe, expect, it } from 'vitest';
import { APP_HEIGHT, trackVisualViewport, type ViewportWindow } from './viewport.ts';

/** A window whose visual viewport the test resizes, as a phone's keyboard does. */
function fakeWindow(height: number | undefined) {
  const props = new Map<string, string>();
  const listeners: Array<() => void> = [];
  const viewport = height === undefined ? undefined : {
    height,
    addEventListener: (_type: string, listener: () => void) => { listeners.push(listener); },
    removeEventListener: (_type: string, listener: () => void) => { listeners.splice(listeners.indexOf(listener), 1); },
  };
  const win: ViewportWindow = {
    ...(viewport === undefined ? {} : { visualViewport: viewport }),
    document: { documentElement: { style: { setProperty: (name: string, value: string | null) => { props.set(name, value ?? ''); }, removeProperty: (name: string) => { const was = props.get(name) ?? ''; props.delete(name); return was; } } } },
  };
  return { win, props, listeners, viewport };
}

describe('trackVisualViewport (Phase 3 item 6)', () => {
  it('sizes the app to what is on screen, shrinking when the keyboard opens, and stops cleanly', () => {
    const { win, props, listeners, viewport } = fakeWindow(844);
    const stop = trackVisualViewport(win);
    expect(props.get(APP_HEIGHT)).toBe('844px');
    if (viewport !== undefined) { viewport.height = 512.4; }
    for (const listener of listeners) { listener(); }
    expect(props.get(APP_HEIGHT)).toBe('512px');
    stop();
    expect(listeners).toHaveLength(0);
    expect(props.has(APP_HEIGHT)).toBe(false);
  });

  it('leaves 100dvh in place where there is no visual viewport', () => {
    const { win, props } = fakeWindow(undefined);
    trackVisualViewport(win)();
    expect(props.size).toBe(0);
  });
});
