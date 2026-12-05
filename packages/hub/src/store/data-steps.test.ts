/**
 * The hub's data steps against their recorded fingerprints (`data-steps.lock.json`): a step whose code changed must
 * raise its rev (so every hub runs it again), and the lock is then updated with
 * `FNLOOM_UPDATE_STEP_LOCK=1 npx vitest run --project unit packages/hub/src/store/data-steps.test.ts`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DATA_STEP_SOURCES, HUB_DATA_STEPS, hubDataStepHeaders, stepFingerprint } from './data-steps.ts';

const LOCK = new URL('./data-steps.lock.json', import.meta.url);
const Lock = z.record(z.string(), z.object({ rev: z.number().int(), fingerprint: z.string() }));

/** Each recorded step's revision and code fingerprint now. */
function current(): z.infer<typeof Lock> {
  return Object.fromEntries(hubDataStepHeaders().filter((header) => header.everyStart !== true && header.onVersionChange !== true).map((header) => {
    const sources = DATA_STEP_SOURCES[header.id];
    if (sources === undefined) throw new Error(`data step ${header.id} has no DATA_STEP_SOURCES entry`);
    return [header.id, { rev: header.rev, fingerprint: stepFingerprint(sources) }];
  }));
}

describe('the data steps', () => {
  it('raise their rev whenever their code changes', () => {
    const now = current();
    if (process.env['FNLOOM_UPDATE_STEP_LOCK'] === '1') writeFileSync(LOCK, `${JSON.stringify(now, null, 2)}\n`);
    const locked = Lock.parse(JSON.parse(readFileSync(LOCK, 'utf8')));
    for (const [id, step] of Object.entries(now)) {
      const was = locked[id];
      if (was === undefined) throw new Error(`data step ${id} is not in data-steps.lock.json: update the lock`);
      if (was.fingerprint !== step.fingerprint && was.rev === step.rev) {
        throw new Error(`data step ${id} changed but its rev is still ${String(step.rev)}: raise it in HUB_DATA_STEPS (every hub runs it again), then update the lock`);
      }
      expect(step.rev).toBeGreaterThanOrEqual(was.rev);
    }
  });

  it('run the fn-names migration again after another version started, and fingerprint text, not formatting', () => {
    expect(HUB_DATA_STEPS.fnNames.onVersionChange).toBe(true);
    // an older hub writes context without its scope columns: filled again after it ran
    expect(HUB_DATA_STEPS.contextScope.onVersionChange).toBe(true);
    const a = function step(): number { return 1; };
    const b = function step(): number { return 2; };
    expect(stepFingerprint([a])).toBe(stepFingerprint([a]));
    expect(stepFingerprint([a])).not.toBe(stepFingerprint([b]));
  });
});
