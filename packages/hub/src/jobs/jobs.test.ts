/**
 * Scheduled jobs on `@ayepi/work` schedules: two schedulers on one backend (two hubs on the same data) fire each
 * occurrence once, with a key for the occurrence; a holding scheduler claims no firings and the other takes over; a
 * job that hands off on hold is stopped and run again elsewhere with the same key; a finished key isn't run again.
 */
import { memoryBackend } from '@ayepi/work';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { NamedLeases } from '../updates/ownership.ts';
import { JobScheduler, type JobRunInfo, type ScheduledJob } from './index.ts';

const schedulers: JobScheduler[] = [];
afterEach(async () => {
  for (const one of schedulers.splice(0)) await one.stop();
});

/** Two schedulers sharing one backend and its leases, each recording which runs it made. */
function twoHubs() {
  const backend = memoryBackend();
  const kv = {
    get: async (key: string) => (await backend.store.get(key)) ?? undefined,
    set: async (key: string, value: string, ttl?: number) => { await backend.store.set(key, value, ttl); },
    delete: async (key: string) => { await backend.store.delete?.(key); },
    setIfNotExists: async (key: string, value: string, ttl?: number) => backend.store.setIfNotExists(key, value, ttl),
  };
  const make = (boot: string): JobScheduler => {
    const scheduler = new JobScheduler(memoryLog().log, { ports: backend, leases: new NamedLeases(kv, boot, 5_000), poll: 50 });
    schedulers.push(scheduler);
    return scheduler;
  };
  return { a: make('hub_a'), b: make('hub_b'), kv };
}

/** A job that records each run as `<hub>:<key>`. */
function recording(hub: string, runs: string[], extra: Partial<ScheduledJob> = {}): ScheduledJob {
  return { name: 'test.tick', every: 1_000, run: (_signal, info: JobRunInfo) => { runs.push(`${hub}:${info.key}`); return Promise.resolve(); }, ...extra };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('scheduled jobs across hubs', () => {
  it('fire each occurrence on one hub only, keyed by its time', async () => {
    const { a, b } = twoHubs();
    const runs: string[] = [];
    a.add(recording('a', runs));
    b.add(recording('b', runs));
    a.start();
    b.start();
    await wait(3_600);
    const keys = runs.map((run) => run.split(':').slice(1).join(':'));
    expect(keys.length).toBeGreaterThanOrEqual(2);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(key).toMatch(/^test\.tick:\d+000$/);
  }, 15_000);

  it('stop firing on a hub asked to hold, and the other takes every occurrence; resume takes them again', async () => {
    const { a, b } = twoHubs();
    const runs: string[] = [];
    a.add(recording('a', runs));
    b.add(recording('b', runs));
    a.start();
    b.start();
    a.hold();
    expect(a.held).toBe(true);
    await wait(2_600);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(runs.every((run) => run.startsWith('b:'))).toBe(true);
    a.resume();
    expect(a.held).toBe(false);
    b.hold();
    runs.length = 0;
    await wait(2_600);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs.every((run) => run.startsWith('a:'))).toBe(true);
  }, 15_000);

  it('hand a job off on hold: it stops through its signal and runs again on the other hub with the same key', async () => {
    const { a, b } = twoHubs();
    const seen: Array<{ hub: string; key: string; attempt: number; aborted?: boolean }> = [];
    const job = (hub: string): ScheduledJob => ({
      name: 'test.long', every: 1_000, onHold: 'handoff',
      run: (signal, info) => new Promise((resolve) => {
        const entry: { hub: string; key: string; attempt: number; aborted?: boolean } = { hub, key: info.key, attempt: info.attempt };
        seen.push(entry);
        if (hub === 'b') { resolve(); return; }
        signal.addEventListener('abort', () => { entry.aborted = true; resolve(); }, { once: true });
      }),
    });
    a.add(job('a'));
    a.start();
    // only a runs until its job is going
    for (let i = 0; i < 40 && seen.length === 0; i += 1) await wait(100);
    expect(seen[0]).toMatchObject({ hub: 'a', attempt: 1 });
    b.add(job('b'));
    b.start();
    b.hold();
    a.hold();
    expect(seen[0]?.aborted).toBe(true);
    b.resume();
    for (let i = 0; i < 60 && !seen.some((entry) => entry.hub === 'b' && entry.key === seen[0]?.key); i += 1) await wait(100);
    const again = seen.find((entry) => entry.hub === 'b' && entry.key === seen[0]?.key);
    expect(again?.attempt).toBeGreaterThan(1);
  }, 15_000);
});

describe('one scheduler', () => {
  it('refuses a taken name or a too-short interval, runs a job now, and never overlaps a run', async () => {
    const jobs = new JobScheduler(memoryLog().log);
    schedulers.push(jobs);
    let release: () => void = () => undefined;
    let runs = 0;
    jobs.add({ name: 'slow', every: 60_000, run: () => { runs += 1; return new Promise((resolve) => { release = resolve; }); } });
    expect(() => { jobs.add({ name: 'slow', every: 60_000, run: () => Promise.resolve() }); }).toThrow(/already/);
    expect(() => { jobs.add({ name: 'fast', every: 10, run: () => Promise.resolve() }); }).toThrow(/1000/);
    expect(jobs.names()).toEqual(['slow']);
    const first = jobs.runNow('slow');
    await expect(jobs.runNow('slow')).resolves.toBe(false);
    release();
    await expect(first).resolves.toBe(true);
    expect(runs).toBe(1);
    await expect(jobs.runNow('none')).rejects.toThrow(/no scheduled job named none/);
  });

  it('runs a job at start once per interval, and a job added after start begins at once', async () => {
    const runs: string[] = [];
    const jobs = new JobScheduler(memoryLog().log, { poll: 50 });
    schedulers.push(jobs);
    jobs.add({ name: 'early', every: 60_000, runAtStart: true, run: (_signal, info) => { runs.push(info.key); return Promise.resolve(); } });
    jobs.start();
    jobs.add(recording('a', runs));
    await wait(1_600);
    expect(runs.filter((key) => key.startsWith('early:start:'))).toHaveLength(1);
    expect(runs.some((key) => key.startsWith('a:test.tick:'))).toBe(true);
  }, 10_000);

  it('logs a job that throws and keeps its schedule', async () => {
    const { log, records } = memoryLog();
    const jobs = new JobScheduler(log, { poll: 50 });
    schedulers.push(jobs);
    jobs.add({ name: 'broken', every: 60_000, run: () => Promise.reject(new Error('boom')) });
    expect(await jobs.runNow('broken')).toBe(true);
    expect(records.some((record) => record.msg === 'job.failed')).toBe(true);
  });
});

describe('a stop and holds', () => {
  it('lets a job that finishes on hold run to the end at a stop, and records it done', async () => {
    const { a, kv } = twoHubs();
    let release: () => void = () => undefined;
    const ran: string[] = [];
    a.add({ name: 'test.finish', every: 1_000, run: (_signal, info) => new Promise((resolve) => { ran.push(info.key); release = () => { resolve(); }; }) });
    a.start();
    for (let i = 0; i < 40 && ran.length === 0; i += 1) await wait(100);
    const stopping = a.stop(5_000);
    await wait(200);
    release();
    await stopping;
    expect(await kv.get(`jobs:done:${ran[0] ?? ''}`)).toBe('1');
  }, 15_000);

  it('never records a job stopped part-way as done: it runs again with its key', async () => {
    const { a, b, kv } = twoHubs();
    const seen: Array<{ hub: string; key: string }> = [];
    a.add({ name: 'test.stuck', every: 1_000, run: (signal, info) => new Promise((resolve) => { seen.push({ hub: 'a', key: info.key }); signal.addEventListener('abort', () => { resolve(); }, { once: true }); }) });
    a.start();
    for (let i = 0; i < 40 && seen.length === 0; i += 1) await wait(100);
    const key = seen[0]?.key ?? '';
    // it doesn't finish within the stop's limit: stopped through its signal
    await a.stop(100);
    expect(await kv.get(`jobs:done:${key}`)).toBeUndefined();
    b.add({ name: 'test.stuck', every: 60_000, run: (_signal, info) => { seen.push({ hub: 'b', key: info.key }); return Promise.resolve(); } });
    b.start();
    for (let i = 0; i < 80 && !seen.some((entry) => entry.hub === 'b' && entry.key === key); i += 1) await wait(100);
    expect(seen.some((entry) => entry.hub === 'b' && entry.key === key)).toBe(true);
  }, 20_000);

  it('fires nothing when held before it starts (a standby hub), runs nothing now while held, and keys a firing by its occurrence', async () => {
    const { a } = twoHubs();
    const runs: string[] = [];
    a.add(recording('a', runs));
    a.hold();
    a.start();
    await wait(2_300);
    expect(runs).toEqual([]);
    await expect(a.runNow('test.tick')).resolves.toBe(false);
    a.resume();
    await wait(2_300);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    for (const run of runs) expect(Number(run.split(':').at(-1)) % 1_000).toBe(0);
  }, 15_000);
});

describe('job firings on the queue', () => {
  it('carry their type and their job\'s name as queue tags', async () => {
    const backend = memoryBackend();
    const scheduler = new JobScheduler(memoryLog().log, { ports: backend, poll: 50 });
    schedulers.push(scheduler);
    const seen: Array<readonly string[]> = [];
    scheduler.add({
      name: 'test.tagged', every: 1_000, runAtStart: true,
      run: async () => { seen.push(...(await backend.queue.list?.({ leased: true }) ?? []).map((item) => item.tags)); },
    });
    scheduler.start();
    await wait(1_500);
    expect(seen.length).toBeGreaterThanOrEqual(1);
    for (const tags of seen) expect(tags).toEqual(['type:hub.job', 'job:test.tagged']);
  }, 15_000);
});

describe('a failing job', () => {
  it('is reported once it threw three firings in a row, and again only after a clean run', async () => {
    const reports: Array<{ job: string; error: string; count: number }> = [];
    const scheduler = new JobScheduler(memoryLog().log, { ports: memoryBackend(), poll: 50, failing: (report) => { reports.push({ ...report }); } });
    schedulers.push(scheduler);
    let fail = true;
    scheduler.add({ name: 'test.flaky', every: 60_000, run: () => (fail ? Promise.reject(new Error('boom')) : Promise.resolve()) });
    for (let n = 0; n < 5; n += 1) await scheduler.runNow('test.flaky');
    expect(reports).toEqual([{ job: 'test.flaky', error: 'boom', count: 3 }]);
    fail = false;
    await scheduler.runNow('test.flaky');
    fail = true;
    for (let n = 0; n < 3; n += 1) await scheduler.runNow('test.flaky');
    expect(reports).toHaveLength(2);
  });
});
