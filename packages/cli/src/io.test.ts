/**
 * The binary's io (`nodeIo`): made without loading Vite, vitest or the hub client, which its parts load the first time a
 * command uses them; they are then the real ones.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeFiles, VitestRunner } from '@fnloom/build';
import { afterEach, describe, expect, it } from 'vitest';
import { nodeIo } from './io.ts';

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** What a promise rejects with, as a message. */
async function refusal(promise: Promise<unknown>): Promise<string> {
  try { await promise; return 'resolved'; } catch (error) { return error instanceof Error ? error.message : String(error); }
}

describe('nodeIo', () => {
  it('loads the test runner when first used, and it is the real one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fnloom-io-'));
    made.push(dir);
    const io = nodeIo(dir, {});
    // a folder with no system.json: refused as the real runner refuses it
    const expected = await refusal(new VitestRunner(new NodeFiles()).run(dir));
    expect(expected).not.toBe('resolved');
    expect(await refusal(io.tests.run(dir))).toBe(expected);
  });
});
