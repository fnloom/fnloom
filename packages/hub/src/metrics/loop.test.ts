/** The event-loop watch: a stretch that holds the loop is caught, with what was running then. */
import { memoryLog } from '../testing.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { begin, during, labelsBefore, labelsDuring, LoopWatch, namedCalls } from './loop.ts';

/** Hold the loop for `ms`. */
function hold(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* busy */ }
}

let watch: LoopWatch | undefined;
afterEach(() => { watch?.stop(); });

describe('the loop watch', () => {
  it('logs a hold over its threshold with the named work that held it, and keeps it for the Workers page', async () => {
    const { log, records } = memoryLog();
    watch = new LoopWatch({ log, clock: Date.now, threshold: 100 });
    watch.start();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const started = Date.now();
    during('convert sheet', () => { hold(250); });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const view = watch.view();
    expect(view.held[0]).toMatchObject({ during: ['convert sheet'] });
    expect(view.held[0]?.ms).toBeGreaterThanOrEqual(150);
    expect(watch.longestSince(started - 1_000)).toBeGreaterThanOrEqual(150);
    expect(view.minute.max).toBeGreaterThanOrEqual(150);
    expect(records.find((entry) => entry.msg === 'hub.loop.held')).toBeDefined();
  });

  it('names work across a promise, and leaves the result and errors alone', async () => {
    const before = performance.now();
    await expect(during('slow read', () => new Promise((resolve) => setTimeout(() => { resolve(7); }, 20)))).resolves.toBe(7);
    expect(() => during('throws', () => { throw new Error('boom'); })).toThrow('boom');
    expect(labelsDuring(before, performance.now())).toEqual(expect.arrayContaining(['slow read', 'throws']));
  });

  it('says nothing when nothing held the loop', async () => {
    const { log, records } = memoryLog();
    watch = new LoopWatch({ log, clock: Date.now, threshold: 200 });
    watch.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(watch.view().held).toEqual([]);
    expect(records.some((entry) => entry.msg === 'hub.loop.held')).toBe(false);
  });
});

describe('naming work', () => {
  it('names a call by its path for the hold, and says what came last before a hold nothing overlapped', async () => {
    const named = namedCalls('link', (_add, inner) => inner());
    expect(await named({ path: '/upload' }, () => Promise.resolve(3))).toBe(3);
    const ended = begin('web /send');
    ended();
    const at = performance.now() + 1;
    expect(labelsBefore(at)).toEqual(expect.arrayContaining(['web /send', 'link /upload']));
  });
});
