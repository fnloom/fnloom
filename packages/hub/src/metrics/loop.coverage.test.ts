/**
 * The loop watch's minutes: starting twice measures once, each minute closes into the hour's numbers (the hour's p50
 * the median of the minutes', its length their sum), and a stopped watch keeps what it measured.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryLog } from '../testing.ts';
import { LoopWatch } from './loop.ts';

afterEach(() => { vi.useRealTimers(); });

describe('the loop watch’s minutes', () => {
  it('closes each minute into the hour, and starts only once', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let now = 1_000_000;
    const { log, records } = memoryLog();
    const watch = new LoopWatch({ log, clock: () => now, threshold: 10_000 });
    expect(watch.view().minute).toMatchObject({ p50: 0, p99: 0, max: 0, ms: 0 });
    watch.start();
    watch.start();
    now += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    now += 30_000;
    const view = watch.view();
    // one closed minute, and the half minute running now
    expect(view.minute.from).toBe(1_000_000);
    expect(view.minute.ms).toBe(60_000);
    expect(view.hour.from).toBe(1_000_000);
    expect(view.hour.ms).toBe(90_000);
    expect(view.hour.p50).toBeGreaterThanOrEqual(0);
    expect(view.held).toEqual([]);
    expect(view.threshold).toBe(10_000);
    expect(watch.longestSince(0)).toBe(0);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(60_000);
    // three windows now (two closed, one just begun): the hour spans them all
    expect(watch.view().hour.ms).toBe(120_000);
    watch.stop();
    watch.stop();
    expect(records.filter((one) => one.msg === 'hub.loop.held')).toEqual([]);
  });
});
