import { priorityDoer } from '@ayepi/core/doer';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { flow, mapConcurrent, Timeline } from './flow.ts';

/** A promise and its settlers, so a test decides when each step finishes. */
function gate<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Lets every queued microtask and timer run. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('flow', () => {
  it('runs each step as soon as the steps it names have values, and types the result from the steps', async () => {
    const log: string[] = [];
    const a = gate<number>();
    const b = gate<string>();
    const running = flow()
      .step('a', () => { log.push('a'); return a.promise; })
      .step('b', () => { log.push('b'); return b.promise; })
      .step('double', ['a'], ({ a: value }) => { log.push('double'); return value * 2; })
      .step('both', ['double', 'b'], async ({ double, b: text }) => { log.push('both'); return `${text}${double}`; })
      .run();
    await tick();
    expect(log).toEqual(['a', 'b']);
    a.resolve(4);
    await tick();
    expect(log).toEqual(['a', 'b', 'double']);
    b.resolve('x');
    const result = await running;
    expect(log).toEqual(['a', 'b', 'double', 'both']);
    expect(result).toEqual({ a: 4, b: 'x', double: 8, both: 'x8' });
    expectTypeOf(result).toEqualTypeOf<{ readonly a: number; readonly b: string; readonly double: number; readonly both: string }>();
  });

  it('runs a flow of no steps to nothing', async () => {
    expect(await flow().run()).toEqual({});
  });

  it('refuses at compile time a step that names a step not added before it, or a name used twice', () => {
    const one = flow().step('a', () => 1);
    // @ts-expect-error "b" is not a step yet
    expect(() => one.step('c', ['b'], () => 2)).toThrow('needs "b"');
    // @ts-expect-error "a" is already a step
    expect(() => one.step('a', () => 2)).toThrow('added twice');
    one.step('c', ['a'], (inputs) => {
      expectTypeOf(inputs.a).toEqualTypeOf<number>();
      // only the named steps are given
      expectTypeOf(inputs).not.toHaveProperty('b');
      return inputs.a;
    });
  });

  it('keeps no more than `limit` steps running, and a step waiting on its inputs holds no slot', async () => {
    let running = 0;
    let most = 0;
    const work = (value: number) => async () => {
      running += 1;
      most = Math.max(most, running);
      await tick();
      running -= 1;
      return value;
    };
    const result = await flow({ limit: 2 })
      .step('a', work(1)).step('b', work(2)).step('c', work(3))
      .step('sum', ['a', 'b', 'c'], ({ a, b, c }) => a + b + c)
      .step('d', work(4))
      .run();
    expect(result.sum).toBe(6);
    expect(result.d).toBe(4);
    expect(most).toBe(2);
  });

  it('runs its steps through a shared doer when given one', async () => {
    const doer = priorityDoer({ max: 1 });
    const log: string[] = [];
    const step = (name: string) => async () => { log.push(`${name}+`); await tick(); log.push(`${name}-`); return name; };
    await flow({ doer }).step('a', step('a')).step('b', step('b')).run();
    expect(log).toEqual(['a+', 'a-', 'b+', 'b-']);
  });

  it('rejects with the first error, aborts the steps still running, starts nothing more, and waits for the running ones', async () => {
    const slow = gate();
    let sawAbort = false;
    let later = false;
    const running = flow()
      .step('fails', async () => { await tick(); throw new Error('boom'); })
      .step('slow', async ({ signal }) => { signal.addEventListener('abort', () => { sawAbort = true; }); await slow.promise; return 1; })
      .step('after', ['fails'], () => { later = true; })
      .run();
    let settled = false;
    void running.catch(() => undefined).finally(() => { settled = true; });
    await tick();
    await tick();
    expect(sawAbort).toBe(true);
    expect(settled).toBe(false);
    slow.resolve();
    await expect(running).rejects.toThrow('boom');
    expect(later).toBe(false);
  });

  it('stops on the caller\'s abort with its reason, and refuses to start when already aborted', async () => {
    const controller = new AbortController();
    let started = 0;
    const running = flow({ signal: controller.signal, limit: 1 })
      .step('a', async ({ signal }) => { started += 1; await new Promise((resolve) => { signal.addEventListener('abort', resolve); }); })
      .step('b', () => { started += 1; })
      .run();
    await tick();
    controller.abort(new Error('stop'));
    await expect(running).rejects.toThrow('stop');
    expect(started).toBe(1);
    await expect(flow({ signal: controller.signal }).step('a', () => 1).run()).rejects.toThrow('stop');
  });
});

describe('mapConcurrent', () => {
  it('keeps the items\' order whatever order they finish in, and at most `limit` run at once', async () => {
    let running = 0;
    let most = 0;
    const result = await mapConcurrent([30, 10, 20, 0], async (ms, index) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, ms));
      running -= 1;
      return `${index}:${ms}`;
    }, { limit: 2 });
    expect(result).toEqual(['0:30', '1:10', '2:20', '3:0']);
    expect(most).toBe(2);
    expectTypeOf(result).toEqualTypeOf<string[]>();
  });

  it('runs everything at once without a limit', async () => {
    const gates = [gate(), gate(), gate()];
    let started = 0;
    const running = mapConcurrent(gates, async (item) => { started += 1; await item.promise; });
    await tick();
    expect(started).toBe(3);
    for (const item of gates) item.resolve();
    await running;
  });

  it('rejects with the first error and starts no more items', async () => {
    const seen: number[] = [];
    await expect(mapConcurrent([1, 2, 3, 4], async (item) => {
      seen.push(item);
      await tick();
      if (item === 1) throw new Error(`bad ${item}`);
      return item;
    }, { limit: 1 })).rejects.toThrow('bad 1');
    expect(seen).toEqual([1]);
  });

  it('returns an empty list for no items, and rejects when already aborted', async () => {
    expect(await mapConcurrent([], () => 1)).toEqual([]);
    await expect(mapConcurrent([1], () => 1, { signal: AbortSignal.abort(new Error('gone')) })).rejects.toThrow('gone');
  });
});

/** A clock a test moves by hand. */
function handClock(start = 1_000) {
  let now = start;
  return { read: () => now, move: (ms: number) => { now += ms; } };
}

describe('Timeline', () => {
  it('records each span with its start after the origin, its duration, and the step that ended last before it as what it waited on', async () => {
    const clock = handClock();
    const timeline = new Timeline(clock.read);
    clock.move(5);
    const value = await timeline.span('first', () => { clock.move(10); return 'one'; });
    await timeline.span('second', async () => { clock.move(3); });
    expect(value).toBe('one');
    expect(timeline.steps).toEqual([
      { name: 'first', start: 5, ms: 10 },
      { name: 'second', start: 15, ms: 3, after: ['first'] },
    ]);
    expect(timeline.elapsed()).toBe(18);
  });

  it('takes the steps a span names as what it waited on, and names steps under a prefix', async () => {
    const clock = handClock();
    const timeline = new Timeline(clock.read);
    await timeline.span('a', () => undefined);
    const part = timeline.under('enrich');
    await part.span('decide', () => { clock.move(2); }, []);
    await part.span('load', () => { clock.move(1); }, ['decide']);
    await part.under('deep').span('x', () => undefined, []);
    expect(timeline.steps.map((step) => [step.name, step.after])).toEqual([
      ['a', undefined], ['enrich.decide', undefined], ['enrich.load', ['enrich.decide']], ['enrich.deep.x', undefined],
    ]);
  });

  it('records a span that throws as failed and passes its error on', async () => {
    const timeline = new Timeline(handClock().read);
    const boom = new Error('boom');
    await expect(timeline.span('bad', () => { throw boom; })).rejects.toBe(boom);
    expect(timeline.steps).toEqual([{ name: 'bad', start: 0, ms: 0, failed: true }]);
  });

  it('lists steps in the order they started, whatever order they ended in', async () => {
    const clock = handClock();
    const timeline = new Timeline(clock.read);
    const slow = gate();
    const late = timeline.span('slow', () => slow.promise, []);
    clock.move(1);
    await timeline.span('quick', () => undefined, []);
    clock.move(4);
    slow.resolve();
    await late;
    expect(timeline.steps).toEqual([{ name: 'slow', start: 0, ms: 5 }, { name: 'quick', start: 1, ms: 0 }]);
  });
});

describe('flow timings', () => {
  it('records each step when it starts, for as long as it runs, with the steps it waited on', async () => {
    const clock = handClock();
    const timeline = new Timeline(clock.read);
    const a = gate<number>();
    const b = gate<number>();
    const running = flow({ timeline })
      .step('a', () => a.promise)
      .step('b', () => b.promise)
      .step('sum', ['a', 'b'], ({ a: x, b: y }) => x + y)
      .run();
    await tick();
    clock.move(3);
    a.resolve(1);
    await tick();
    clock.move(7);
    b.resolve(2);
    expect((await running).sum).toBe(3);
    expect(timeline.steps).toEqual([
      { name: 'a', start: 0, ms: 3 },
      { name: 'b', start: 0, ms: 10 },
      { name: 'sum', start: 10, ms: 0, after: ['a', 'b'] },
    ]);
  });

  it('records the step that failed the flow as failed, the flow rejecting with its error', async () => {
    const timeline = new Timeline(handClock().read);
    const boom = new Error('boom');
    await expect(flow({ timeline }).step('ok', () => 1).step('bad', ['ok'], () => { throw boom; }).step('never', ['bad'], () => 2).run()).rejects.toBe(boom);
    expect(timeline.steps).toEqual([{ name: 'ok', start: 0, ms: 0 }, { name: 'bad', start: 0, ms: 0, after: ['ok'], failed: true }]);
  });

  it('records a step queued behind a limit from when it got its slot', async () => {
    const clock = handClock();
    const timeline = new Timeline(clock.read);
    const first = gate();
    const running = flow({ timeline, limit: 1 }).step('first', () => first.promise).step('second', () => undefined).run();
    await tick();
    clock.move(6);
    first.resolve();
    await running;
    expect(timeline.steps).toEqual([{ name: 'first', start: 0, ms: 6 }, { name: 'second', start: 6, ms: 0 }]);
  });
});
