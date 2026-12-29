import { afterEach, describe, expect, it, vi } from 'vitest';
import { COALESCE_MS, coalesced } from './coalesce.ts';

afterEach(() => { vi.useRealTimers(); });

describe('coalesced', () => {
  it('runs once for a burst, a wait after its first ask, and again for the next burst', () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const ask = coalesced(run);
    ask(); ask(); ask();
    vi.advanceTimersByTime(COALESCE_MS - 1);
    expect(run).not.toHaveBeenCalled();
    ask();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    ask();
    vi.advanceTimersByTime(COALESCE_MS);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('forgets an ask still waiting when cancelled', () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const ask = coalesced(run, 100);
    ask();
    ask.cancel();
    vi.advanceTimersByTime(500);
    expect(run).not.toHaveBeenCalled();
  });
});
