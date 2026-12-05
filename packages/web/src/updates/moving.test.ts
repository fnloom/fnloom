/**
 * A window whose hub moved: the close is read, the socket reconnects at once, and a window that must reload does so
 * once nobody has used it for a while (and at most two minutes later).
 */
import { describe, expect, it } from 'vitest';
import { IDLE_FOR, MovingWindow, parseMoving, RELOAD_WITHIN, type MovingWindowDeps } from './moving.ts';

function fake(lastInput: number): { window: MovingWindow; seen: string[]; tick: (ms: number) => void; input: (at: number) => void } {
  let now = 1_000_000;
  let last = lastInput;
  const seen: string[] = [];
  let timer: (() => void) | undefined;
  const deps: MovingWindowDeps = {
    reconnect: () => { seen.push('reconnect'); }, reload: () => { seen.push('reload'); }, lastInput: () => last, clock: () => now,
    every: (fn) => { timer = fn; return () => { timer = undefined; }; },
  };
  return {
    window: new MovingWindow(deps), seen,
    tick: (ms) => { now += ms; timer?.(); },
    input: (at) => { last = now + at; },
  };
}

describe('a window whose hub moved', () => {
  it('reads the close', () => {
    expect(parseMoving(4001, '{"to":"0.10.0","refresh":"required"}')).toEqual({ to: '0.10.0', refresh: 'required' });
    expect(parseMoving(4001, 'moving')).toEqual({ to: '', refresh: 'none' });
    expect(parseMoving(1000, '')).toBeUndefined();
  });

  it('only reconnects for a soft refresh', () => {
    const { window, seen } = fake(0);
    window.moved({ to: '0.10.0', refresh: 'soft' });
    expect(seen).toEqual(['reconnect']);
    expect(window.reloading).toBe(false);
  });

  it('reloads at once when nobody has used it lately', () => {
    const { window, seen } = fake(0);
    window.moved({ to: '0.10.0', refresh: 'required' });
    expect(seen).toEqual(['reconnect', 'reload']);
  });

  it('waits while someone types, then reloads once they stop, and never past two minutes', () => {
    const typing = fake(1_000_000);
    typing.window.moved({ to: '0.10.0', refresh: 'required' });
    expect(typing.seen).toEqual(['reconnect']);
    typing.tick(IDLE_FOR / 2);
    expect(typing.seen).toEqual(['reconnect']);
    typing.tick(IDLE_FOR);
    expect(typing.seen).toEqual(['reconnect', 'reload']);
    const busy = fake(1_000_000);
    busy.window.moved({ to: '0.10.0', refresh: 'required' });
    for (let at = 0; at < RELOAD_WITHIN; at += 5_000) { busy.input(0); busy.tick(5_000); }
    expect(busy.seen).toEqual(['reconnect', 'reload']);
  });
});
