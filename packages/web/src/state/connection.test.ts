/**
 * The connection banner's store under a fake clock and a fake page: it speaks only when the connection really dropped
 * for a while with the page in view, says "Back online" only after "Offline", fades, can be dismissed, says
 * "Connection unstable" once for a flapping line, follows the setting, and always tells listeners it came back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeConnection, memoryStore } from '../test/fakes.ts';
import { BACK_ONLINE_FOR, CONNECTION_KEY, ConnectionStore, GRACE, OFFLINE_AFTER, STABLE_AFTER, type ConnectionDeps } from './connection.ts';
import type { NetworkLink, PageLooking } from './page.ts';

/** A page or network a test turns on and off. */
function toggle(initial = true): PageLooking & NetworkLink & { set(on: boolean): void } {
  let on = initial;
  const listeners = new Set<() => void>();
  return {
    now: () => on,
    watch: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    set: (next) => { on = next; for (const listener of [...listeners]) { listener(); } },
  };
}

function setup(deps: Partial<ConnectionDeps> = {}) {
  const socket = fakeConnection();
  const page = toggle();
  const network = toggle();
  const reconnect = vi.fn();
  const store = new ConnectionStore(socket, { looking: page, network, reconnect, clock: Date.now, ...deps });
  const back = vi.fn();
  store.onReconnect(back);
  return { socket, page, network, reconnect, store, back };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('the connection banner', () => {
  it('(a) says nothing for a page hidden 5 minutes, and the stores still catch up when it is back', () => {
    const t = setup();
    t.page.set(false);
    t.socket.set('offline');
    vi.advanceTimersByTime(5 * 60_000);
    expect(t.store.shown.value).toBe('online');
    // back in view: the socket is asked to connect at once, and nothing shows while it does
    t.page.set(true);
    expect(t.reconnect).toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    t.socket.set('online');
    expect(t.back).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(GRACE * 2);
    expect(t.store.shown.value).toBe('online');
  });

  it('(b) says nothing for a 2-second drop with the page in view', () => {
    const t = setup();
    t.socket.set('offline');
    expect(t.store.down.value).toBe(true);
    vi.advanceTimersByTime(2_000);
    t.socket.set('online');
    vi.advanceTimersByTime(GRACE);
    expect(t.store.shown.value).toBe('online');
    expect(t.back).toHaveBeenCalledOnce();
  });

  it('(c) says "Offline" after a 20-second drop, then "Back online" that fades; dismissed, it stays closed for that outage', () => {
    const t = setup();
    t.socket.set('offline');
    vi.advanceTimersByTime(GRACE - 1);
    expect(t.store.shown.value).toBe('online');
    vi.advanceTimersByTime(1);
    expect(t.store.shown.value).toBe('offline');
    vi.advanceTimersByTime(20_000 - GRACE);
    t.socket.set('online');
    expect(t.store.shown.value).toBe('back');
    vi.advanceTimersByTime(BACK_ONLINE_FOR);
    expect(t.store.shown.value).toBe('online');

    // the next outage: dismissed while offline, it stays closed, and no "Back online" follows
    vi.advanceTimersByTime(120_000);
    t.socket.set('offline');
    vi.advanceTimersByTime(GRACE);
    expect(t.store.shown.value).toBe('offline');
    t.store.dismiss();
    expect(t.store.shown.value).toBe('online');
    vi.advanceTimersByTime(30_000);
    expect(t.store.shown.value).toBe('online');
    t.socket.set('online');
    expect(t.store.shown.value).toBe('online');
    // "Back online" closes on a tap too
    vi.advanceTimersByTime(120_000);
    t.socket.set('offline');
    vi.advanceTimersByTime(GRACE);
    t.socket.set('online');
    expect(t.store.shown.value).toBe('back');
    t.store.dismiss();
    expect(t.store.shown.value).toBe('online');
    expect(t.store.state.value).toBe('online');
  });

  it('(d) says "Connection unstable" once for a line that keeps dropping (offline, online, offline), until it stays up a while', () => {
    const t = setup();
    const seen = new Set<string>();
    /** A drop that outlasts the grace, then back for a few seconds. */
    const flap = (): void => {
      t.socket.set('offline');
      vi.advanceTimersByTime(GRACE + 2_000);
      seen.add(t.store.shown.value);
      t.socket.set('online');
      seen.add(t.store.shown.value);
      vi.advanceTimersByTime(5_000);
      seen.add(t.store.shown.value);
    };
    flap();
    expect([...seen]).toEqual(['offline', 'back', 'online']);
    seen.clear();
    flap();
    flap();
    flap();
    expect([...seen]).toEqual(['unstable']);
    vi.advanceTimersByTime(STABLE_AFTER);
    expect(t.store.shown.value).toBe('online');
    // settled: the next lasting drop takes the normal path again
    vi.advanceTimersByTime(1_000);
    t.socket.set('offline');
    vi.advanceTimersByTime(GRACE);
    expect(t.store.shown.value).toBe('offline');
  });

  it('never counts blips shorter than the grace, however many', () => {
    const t = setup();
    for (let i = 0; i < 5; i++) {
      t.socket.set('offline');
      vi.advanceTimersByTime(1_000);
      expect(t.store.shown.value).toBe('online');
      t.socket.set('online');
      vi.advanceTimersByTime(1_000);
    }
    expect(t.store.shown.value).toBe('online');
    expect(t.back).toHaveBeenCalledTimes(5);
  });

  it('counts a drop from when the page came back, not from when the socket closed while hidden', () => {
    const t = setup();
    t.page.set(false);
    t.socket.set('offline');
    vi.advanceTimersByTime(60_000);
    t.page.set(true);
    vi.advanceTimersByTime(GRACE - 1);
    expect(t.store.shown.value).toBe('online');
    vi.advanceTimersByTime(1);
    expect(t.store.shown.value).toBe('offline');
    // hidden again while offline shows: the banner keeps what it said
    t.page.set(false);
    expect(t.store.shown.value).toBe('offline');
  });

  it('never keeps "Back online" up when the line drops again', () => {
    const t = setup();
    t.socket.set('offline');
    vi.advanceTimersByTime(GRACE);
    t.socket.set('online');
    expect(t.store.shown.value).toBe('back');
    t.socket.set('offline');
    expect(t.store.shown.value).toBe('online');
    vi.advanceTimersByTime(GRACE);
    // and a second lasting drop so soon says the line keeps dropping
    expect(t.store.shown.value).toBe('unstable');
  });

  it('takes the browser’s offline event as a drop, and its online event as a cue to reconnect', () => {
    const t = setup();
    t.network.set(false);
    expect(t.store.down.value).toBe(true);
    vi.advanceTimersByTime(GRACE);
    expect(t.store.shown.value).toBe('offline');
    t.network.set(true);
    expect(t.reconnect).toHaveBeenCalled();
    expect(t.store.shown.value).toBe('back');
  });

  it('pings the hub before saying offline: a hub that answers gets one more grace', async () => {
    let answers = true;
    const ping = vi.fn(() => Promise.resolve(answers));
    const t = setup({ ping });
    t.socket.set('offline');
    await vi.advanceTimersByTimeAsync(GRACE);
    expect(ping).toHaveBeenCalledOnce();
    expect(t.reconnect).toHaveBeenCalled();
    expect(t.store.shown.value).toBe('online');
    answers = false;
    await vi.advanceTimersByTimeAsync(GRACE);
    expect(t.store.shown.value).toBe('offline');
  });

  it('follows the setting: "always" after a short drop, "never" not at all; saved per device', () => {
    const store = memoryStore();
    const t = setup({ store });
    expect(t.store.show.value).toBe('away');
    t.store.show.value = 'always';
    expect(store.data.get(CONNECTION_KEY)).toContain('always');
    t.socket.set('offline');
    vi.advanceTimersByTime(OFFLINE_AFTER);
    expect(t.store.shown.value).toBe('offline');
    t.store.show.value = 'never';
    expect(t.store.shown.value).toBe('online');
    t.socket.set('online');
    expect(t.back).toHaveBeenCalledOnce();
    expect(new ConnectionStore(fakeConnection(), { store, looking: toggle(), network: toggle() }).show.value).toBe('never');
  });

  it('says offline for a hub that was unreachable from the start', () => {
    const store = new ConnectionStore(fakeConnection('offline'), { looking: toggle(), network: toggle() });
    vi.advanceTimersByTime(GRACE);
    expect(store.shown.value).toBe('offline');
    store.dispose();
  });
});
