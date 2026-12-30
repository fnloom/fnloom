/**
 * Coalesced run progress: fractions at most once every 250 ms (the newest wins, the last one is never lost), message
 * changes and steps at once and in order; and, end to end through a served system, a fn that sets its fraction once
 * per line of a long stream makes a handful of hub calls, with its final fraction sent before the outcome.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fn, linear } from '../fn.ts';
import { g } from '../gin.ts';
import { system } from '../system.ts';
import { serve, type RunningSystem } from './index.ts';
import { CoalescedProgress, PROGRESS_EVERY, type ProgressReport } from './progress.ts';
import { FakeHub } from './testing.ts';

afterEach(() => { vi.useRealTimers(); });

function reporter(): { progress: CoalescedProgress; sent: ProgressReport[] } {
  const sent: ProgressReport[] = [];
  return { progress: new CoalescedProgress((report) => { sent.push(report); }, () => Date.now()), sent };
}

describe('coalesced progress', () => {
  it('sends the first fraction at once and the newest of a burst after the interval', () => {
    vi.useFakeTimers();
    const { progress, sent } = reporter();
    progress.set(0.1, 'pulling');
    for (let i = 2; i <= 9; i += 1) { progress.set(i / 10, 'pulling'); }
    expect(sent).toEqual([{ fraction: 0.1, message: 'pulling' }]);
    vi.advanceTimersByTime(PROGRESS_EVERY);
    expect(sent).toEqual([{ fraction: 0.1, message: 'pulling' }, { fraction: 0.9, message: 'pulling' }]);
    // nothing waits, so the timer sends nothing more
    vi.advanceTimersByTime(PROGRESS_EVERY * 4);
    expect(sent).toHaveLength(2);
  });

  it('sends a fraction at once when its message changes, and clamps it', () => {
    vi.useFakeTimers();
    const { progress, sent } = reporter();
    progress.set(-1, 'a');
    progress.set(0.5, 'a');
    progress.set(3, 'b');
    expect(sent).toEqual([{ fraction: 0, message: 'a' }, { fraction: 1, message: 'b' }]);
    vi.advanceTimersByTime(PROGRESS_EVERY);
    // the waiting 0.5 was superseded by the newer report, not sent after it
    expect(sent).toHaveLength(2);
  });

  it('sends a step at once, after the fraction still waiting', () => {
    vi.useFakeTimers();
    const { progress, sent } = reporter();
    progress.set(0.2);
    progress.set(0.4);
    progress.step('copy', 'active', 'copying');
    progress.step('copy', 'done');
    expect(sent).toEqual([{ fraction: 0.2 }, { fraction: 0.4 }, { step: 'copy', status: 'active', detail: 'copying' }, { step: 'copy', status: 'done' }]);
  });

  it('flushes what waits, and only that', () => {
    vi.useFakeTimers();
    const { progress, sent } = reporter();
    progress.flush();
    progress.set(0.3);
    progress.set(0.6);
    progress.flush();
    progress.flush();
    expect(sent).toEqual([{ fraction: 0.3 }, { fraction: 0.6 }]);
    vi.advanceTimersByTime(PROGRESS_EVERY);
    expect(sent).toHaveLength(2);
  });
});

const puller = system('puller', { description: 'Reads a long stream.' }).with({
  fns: { pull: fn({ description: 'Pull with a fraction per line.', args: g.obj({ lines: g.num() }), returns: g.num(), progress: linear }) },
});

describe('a run\'s progress through the hub', () => {
  let running: RunningSystem<'puller'> | undefined;
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });

  it('makes a few hub calls for thousands of fraction updates, ending with the last one', async () => {
    const hub = new FakeHub();
    running = await serve(puller, {
      fns: {
        pull: {
          async run(args, ctx) {
            for (let line = 1; line <= args.lines; line += 1) {
              ctx.progress.set(line / args.lines, 'pulling');
              if (line % 500 === 0) { await new Promise((resolve) => setTimeout(resolve, 1)); }
            }
            return ctx.done(args.lines);
          },
        },
      },
    }, { hub: 'ws://hub.test/link', state: 'unused', version: '1' }, hub.host());
    await running.ready();
    const outcome = await hub.run('puller/pull', { lines: 5_000 });
    expect(outcome).toEqual({ status: 'done', result: 5_000 });
    const fractions = hub.progress.map((p) => p.progress);
    // one call per line before; now the first, about one per 250 ms, and the last
    expect(fractions.length).toBeLessThan(20);
    expect(fractions[0]).toEqual({ fraction: 1 / 5_000, message: 'pulling' });
    expect(fractions.at(-1)).toEqual({ fraction: 1, message: 'pulling' });
  });
});
