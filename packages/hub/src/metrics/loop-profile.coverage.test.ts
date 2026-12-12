/**
 * The loop profiler's life over a stand-in inspector session: it enables V8's profiler and starts a profile, explains
 * the holds it is given once their profile is read (and starts another), tells its own reading apart from holds,
 * stops quietly, and turns itself off (saying why) when the inspector can't be used. The loop watch logs both.
 */
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryLog } from '../testing.ts';
import { LoopProfiler, type HoldProfile, type ProfiledHold } from './loop-profile.ts';
import { during, LoopWatch } from './loop.ts';

/** What the stand-in session was asked, and how it answers. */
const inspector = vi.hoisted(() => {
  const state: { posts: string[]; connected: number; disconnected: number; failOn: string | undefined; failConnect: boolean; profile: unknown } = {
    posts: [], connected: 0, disconnected: 0, failOn: undefined, failConnect: false, profile: undefined,
  };
  return state;
});

vi.mock('node:inspector/promises', () => ({
  Session: class {
    connect(): void {
      if (inspector.failConnect) throw new Error('inspector in use');
      inspector.connected++;
    }
    disconnect(): void { inspector.disconnected++; }
    post(method: string): Promise<unknown> {
      inspector.posts.push(method);
      if (method === inspector.failOn) return Promise.reject(new Error(`${method} refused`));
      return Promise.resolve(method === 'Profiler.stop' ? { profile: inspector.profile } : {});
    }
  },
}));

const ours = 'file:///E:/repo/packages/hub/src/store/vectors.ts';

/**
 * A profile started at `from` (on `performance.now()`'s clock) sampled every millisecond for `span` ms from its start:
 * mostly in a dependency (`all`), every third sample in fnloom's own `search` above it.
 */
function profileAround(from: number, span = 3) {
  const samples = Array.from({ length: span }, (_, i) => (i % 3 === 2 ? 2 : 3));
  return {
    // started when it was asked for: our clock times 1000, so the offset is about 0
    startTime: from * 1_000,
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: 0 }, children: [2] },
      { id: 2, callFrame: { functionName: 'search', url: ours, lineNumber: 157 }, children: [3] },
      { id: 3, callFrame: { functionName: 'all', url: 'file:///E:/repo/node_modules/better-sqlite3/lib/x.js', lineNumber: 0 }, children: [] },
    ],
    samples,
    timeDeltas: samples.map(() => 1_000),
  };
}

beforeEach(() => {
  inspector.posts = [];
  inspector.connected = 0;
  inspector.disconnected = 0;
  inspector.failOn = undefined;
  inspector.failConnect = false;
  inspector.profile = undefined;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => { vi.useRealTimers(); });

describe('the loop profiler', () => {
  it('starts V8’s profiler once, and explains a hold from the profile read a second later', async () => {
    const reports: [ProfiledHold, HoldProfile][] = [];
    const failed: unknown[] = [];
    const profiler = new LoopProfiler({ report: (hold, profile) => { reports.push([hold, profile]); }, failed: (error) => { failed.push(error); } });
    await profiler.start();
    await profiler.start();
    expect(inspector.connected).toBe(1);
    expect(inspector.posts).toEqual(['Profiler.enable', 'Profiler.setSamplingInterval', 'Profiler.start']);

    const from = performance.now();
    inspector.profile = profileAround(from);
    // the hold spans the profile's start, however long starting it took
    const hold = { from: from - 1_000, to: from + 1_000, ms: 2_000, during: ['index'] };
    profiler.explain(hold);
    await vi.advanceTimersByTimeAsync(999);
    expect(reports).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.[0]).toBe(hold);
    expect(reports[0]?.[1].samples).toBeGreaterThan(0);
    expect(reports[0]?.[1].self[0]).toMatch(/^all better-sqlite3:1 /);
    expect(reports[0]?.[1].code[0]).toMatch(/^search packages\/hub\/src\/store\/vectors\.ts:158 /);
    // it started another profile after reading this one
    expect(inspector.posts.slice(3)).toEqual(['Profiler.stop', 'Profiler.start']);
    expect(failed).toEqual([]);

    // its own reading is its own, not a hold; a stretch long before isn't
    const now = performance.now();
    expect(profiler.own(from - 1, now + 1)).toBe(true);
    expect(profiler.own(from - 10_000, from - 9_000)).toBe(false);

    // with nothing waiting it reads again only after a minute
    await vi.advanceTimersByTimeAsync(59_999);
    expect(inspector.posts.filter((post) => post === 'Profiler.stop')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(inspector.posts.filter((post) => post === 'Profiler.stop')).toHaveLength(2);
    expect(reports).toHaveLength(1);

    profiler.stop();
    expect(inspector.disconnected).toBe(1);
    // stopped: holds aren't waited on, and no profile is read any more
    profiler.explain(hold);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(inspector.posts.filter((post) => post === 'Profiler.stop')).toHaveLength(2);
  });

  it('turns itself off and says why when the inspector refuses, at start or when reading', async () => {
    const failed: string[] = [];
    const options = { report: () => undefined, failed: (error: unknown) => { failed.push(error instanceof Error ? error.message : String(error)); } };
    inspector.failOn = 'Profiler.enable';
    await new LoopProfiler(options).start();
    expect(failed).toEqual(['Profiler.enable refused']);
    expect(inspector.disconnected).toBe(1);

    inspector.failOn = 'Profiler.stop';
    const profiler = new LoopProfiler(options);
    await profiler.start();
    profiler.explain({ from: 0, to: 1, ms: 1, during: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(failed).toEqual(['Profiler.enable refused', 'Profiler.stop refused']);
    expect(inspector.disconnected).toBe(2);
    // the failed read still counts as its own stretch
    expect(profiler.own(performance.now() - 5_000, performance.now() + 1)).toBe(true);
  });
});

describe('the loop watch with the profiler on', () => {
  let watch: LoopWatch | undefined;
  afterEach(() => { watch?.stop(); watch = undefined; });

  it('logs that profiling is off when the inspector can’t be used', async () => {
    inspector.failConnect = true;
    const { log, records } = memoryLog();
    watch = new LoopWatch({ log, clock: Date.now, threshold: 100, profile: true });
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(records.find((entry) => entry.msg === 'hub.loop.profile.off')).toMatchObject({ error: { message: 'inspector in use' } });
  });

  it('logs a hold’s profile once it is read', async () => {
    const { log, records } = memoryLog();
    watch = new LoopWatch({ log, clock: Date.now, threshold: 50, profile: true });
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    const from = performance.now();
    // samples over the second around the hold, wherever the profile started
    inspector.profile = profileAround(from, 1_000);
    // hold the loop past the threshold, then let the watch's ticker (a real interval) notice
    during('rebuild', () => { const until = performance.now() + 120; while (performance.now() < until) { /* hold */ } });
    await new Promise<void>((resolve) => { const timer = setInterval(() => { if (records.some((entry) => entry.msg === 'hub.loop.held')) { clearInterval(timer); resolve(); } }, 5); });
    await vi.advanceTimersByTimeAsync(1_000);
    const logged = records.find((entry) => entry.msg === 'hub.loop.profile');
    expect(logged).toMatchObject({ during: 'rebuild' });
    expect(JSON.stringify(logged)).toMatch(/"self":"all better-sqlite3:1 \d+%/);
  });
});
