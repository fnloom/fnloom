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
