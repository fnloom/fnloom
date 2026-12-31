import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Supervisor } from './supervise.ts';

/** A process that never exits by itself, whose answer to each check is set by the test. */
function fakeProcess(answer: () => boolean | undefined) {
  let started = 0;
  return {
    get started() { return started; },
    target: {
      name: 'fake',
      start: () => { started += 1; return { id: started }; },
      alive: () => Promise.resolve(answer()),
      exited: () => new Promise<number | null>(() => undefined),
      halt: () => Promise.resolve(),
      recent: () => [],
    },
  };
}

describe('the dev supervisor', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('restarts a process that did not answer for its misses in a row', async () => {
    vi.useFakeTimers();
    const log = join(mkdtempSync(join(tmpdir(), 'supervise-')), 'crashes.log');
    const fake = fakeProcess(() => false);
    const supervisor = new Supervisor(fake.target, { delay: 10, every: 100, misses: 3, log });
    await vi.advanceTimersByTimeAsync(350);
    expect(fake.started).toBe(2);
    expect(readFileSync(log, 'utf8')).toContain('did not answer for 3 checks in a row');
    await supervisor.stop();
  });

  it('gives a process that is still starting its patience before its misses count, and only until it first answers', async () => {
    vi.useFakeTimers();
    const log = join(mkdtempSync(join(tmpdir(), 'supervise-')), 'crashes.log');
    let answer = false;
    const fake = fakeProcess(() => answer);
    // a slow first start (a hub with an extension on a cold cache): silent for longer than every x misses, within patience
    const supervisor = new Supervisor(fake.target, { delay: 10, every: 100, misses: 3, patience: 1_000, log });
    await vi.advanceTimersByTimeAsync(950);
    expect(fake.started).toBe(1);
    expect(existsSync(log)).toBe(false);
    answer = true;
    await vi.advanceTimersByTimeAsync(100);
    // once it has answered, silence counts at once: patience was only for the start
    answer = false;
    await vi.advanceTimersByTimeAsync(300);
    expect(fake.started).toBe(2);
    expect(readFileSync(log, 'utf8')).toContain('did not answer for 3 checks in a row');
    // the restarted process gets its patience again
    await vi.advanceTimersByTimeAsync(800);
    expect(fake.started).toBe(2);
    await supervisor.stop();
  });

  it('restarts a process that never answers once its patience has run out', async () => {
    vi.useFakeTimers();
    const log = join(mkdtempSync(join(tmpdir(), 'supervise-')), 'crashes.log');
    const fake = fakeProcess(() => false);
    const supervisor = new Supervisor(fake.target, { delay: 10, every: 100, misses: 3, patience: 1_000, log });
    await vi.advanceTimersByTimeAsync(1_250);
    expect(fake.started).toBe(2);
    await supervisor.stop();
  });

  it('counts no miss while it can’t be told (the hub a system links to isn’t answering)', async () => {
    vi.useFakeTimers();
    const log = join(mkdtempSync(join(tmpdir(), 'supervise-')), 'crashes.log');
    let answer: boolean | undefined = false;
    const fake = fakeProcess(() => answer);
    const supervisor = new Supervisor(fake.target, { delay: 10, every: 100, misses: 3, log });
    // two misses, then the hub is away for a long time: unknown checks neither count nor clear the misses
    await vi.advanceTimersByTimeAsync(250);
    answer = undefined;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.started).toBe(1);
    expect(existsSync(log)).toBe(false);
    answer = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(fake.started).toBe(2);
    await supervisor.stop();
  });
});
