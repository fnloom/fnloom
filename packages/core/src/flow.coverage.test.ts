/**
 * Flows and timelines at their edges: a step with no body, an abort raised from inside a running step, and recording
 * or reading the clock through a prefixed part of a timeline.
 */
import { describe, expect, it } from 'vitest';
import { flow, mapConcurrent, Timeline, type Flow } from './flow.ts';

describe('flow edges', () => {
  it('runs a step named with only its inputs as a step of no value', async () => {
    const first = flow().step('a', () => 1);
    // the typed overloads always take a body; a caller without types may leave it out
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- reaching the untyped form a JavaScript caller uses
    const loose = first as unknown as { step(name: string, after: readonly string[]): Flow<{ a: number; b: unknown }> };
    expect(await loose.step('b', ['a']).run()).toEqual({ a: 1, b: undefined });
  });

  it('starts no further step once a running one aborts the caller’s signal', async () => {
    const controller = new AbortController();
    const stop = new Error('stop');
    let secondRan = false;
    const run = flow({ signal: controller.signal })
      .step('a', () => { controller.abort(stop); return 1; })
      .step('b', () => { secondRan = true; return 2; })
      .run();
    await expect(run).rejects.toBe(stop);
    expect(secondRan).toBe(false);
  });

  it('starts no further item once a running one aborts the caller’s signal', async () => {
    const controller = new AbortController();
    const stop = new Error('stop');
    const ran: number[] = [];
    const run = mapConcurrent([0, 1, 2], (item) => {
      ran.push(item);
      if (item === 0) controller.abort(stop);
      return item;
    }, { signal: controller.signal });
    await expect(run).rejects.toBe(stop);
    expect(ran).toEqual([0]);
  });
});

describe('a prefixed part of a timeline', () => {
  it('records already-timed steps under its prefix, and reads the timeline’s clock', () => {
    let now = 100;
    const timeline = new Timeline(() => now, 100);
    const part = timeline.under('load').under('page');
    now = 107;
    expect(part.now()).toBe(107);
    part.record('fetch', 101, 104);
    part.record('parse', 104, 106, ['fetch'], true);
    expect(timeline.steps).toEqual([
      { name: 'load.page.fetch', start: 1, ms: 3 },
      { name: 'load.page.parse', start: 4, ms: 2, after: ['load.page.fetch'], failed: true },
    ]);
    expect(timeline.elapsed()).toBe(7);
  });
});
