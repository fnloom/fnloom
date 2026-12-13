/**
 * How many jobs a hub is running now (`JobScheduler.running`, what a drain waits on): none at rest, one while a job
 * runs, none again once it ends.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import { JobScheduler } from './index.ts';

const schedulers: JobScheduler[] = [];
afterEach(async () => { for (const one of schedulers.splice(0)) await one.stop(); });

describe('the jobs running now', () => {
  it('counts a job while it runs, and not before or after', async () => {
    const jobs = new JobScheduler(memoryLog().log, { poll: 50 });
    schedulers.push(jobs);
    let finish: () => void = () => undefined;
    jobs.add({ name: 'test.slow', every: 60_000, run: () => new Promise<void>((resolve) => { finish = resolve; }) });
    expect(jobs.names()).toEqual(['test.slow']);
    expect(jobs.running).toBe(0);
    const ran = jobs.runNow('test.slow');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(jobs.running).toBe(1);
    finish();
    await expect(ran).resolves.toBe(true);
    expect(jobs.running).toBe(0);
  });
});
