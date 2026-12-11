/**
 * The code config page's test run: the sample program checks and runs within the limits it is given, and a limit it
 * can't keep to is said in words.
 */
import { describe, expect, it } from 'vitest';
import { tryProgram } from './config-checks.ts';

describe('the test run', () => {
  it('runs the sample within the limits', async () => {
    const found = await tryProgram({ timeout: 5_000, maxCalls: 0 });
    expect(found).toMatchObject({ ok: true });
    expect(JSON.parse(found.result ?? '{}')).toMatchObject({ total: 108.25 });
  });
});
