import { fn, g, hub } from '@fnloom/sdk';
import { type Json, type OutcomeWire, type QualifiedName, type RunId, type Turn } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { RUN_CHECKS } from './hub-fns.ts';
import type { RunInput } from './index.ts';
import { ALICE, executionRig, settle, until, type ExecutionRig } from './testing.ts';

const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const read = fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] });

let rig: ExecutionRig;
afterEach(async () => { await rig.module.stop(); });

const input = (turn: Turn, fnName: QualifiedName, args: Json, key = 'k'): RunInput => ({
  fn: fnName, args, turn: turn.id, key, actor: ALICE, caller: ALICE, priority: 'interactive', background: false, handlers: [],
});

/** A rig with a long fs/read (it ends when `finish` is called) moved to the background, and the run fns in the catalog. */
async function backgroundRun(): Promise<{ r: ExecutionRig; turn: Turn; run: RunId; finish: (outcome: OutcomeWire) => void }> {
  rig = await executionRig();
  const r = rig;
  r.catalog.add('fs', 'read', read);
  r.catalog.add('hub', 'run_wait', fn({ description: 'Wait.', args: hub.fns.run_wait.args, returns: hub.fns.run_wait.returns, tags: ['read'] }));
  r.catalog.add('hub', 'run_status', fn({ description: 'Status.', args: hub.fns.run_status.args, returns: hub.fns.run_status.returns, tags: ['read'] }));
  await r.module.start();
  let finish: (outcome: OutcomeWire) => void = () => undefined;
  r.connect('fs').behaviour.run = () => new Promise((resolve) => { finish = resolve; });
  const turn = await r.turn();
  const { run } = await r.module.runs.start(input(turn, 'fs/read', { path: 'big.txt' }));
  await until(async () => (await r.module.runs.get(run))?.status === 'running', 'the read to run');
  await r.module.runs.allow(run, { background: true });
  expect(await r.module.runs.background(run)).toBe(true);
  return { r, turn, run, finish: (outcome) => { finish(outcome); } };
}

describe('hub/run_wait', () => {
  it('waits for a background run to end, through its progress, instead of answering at once', async () => {
    const { r, turn, run, finish } = await backgroundRun();
    const wait = await r.module.runs.start(input(turn, 'hub/run_wait', { run, timeout: 60_000 }, 'wait'));
    let answered: unknown;
    void wait.settled.then((settled) => { answered = settled; });
    // the run goes on reporting how far it is: none of that ends the wait
    await r.module.runs.progress(run, { fraction: 0.5, message: 'Half way' });
    await r.module.runs.progress(run, { fraction: 1, message: 'Writing it up' });
    await settle(50);
    expect(answered).toBeUndefined();
    expect((await r.module.runs.get(wait.run))?.status).toBe('running');
    finish({ status: 'done', result: 'the whole file' });
    expect(await wait.settled).toEqual({ status: 'done', result: { status: 'done', result: 'the whole file' } });
  });

  it('answers a run still going at its timeout with its progress and a note to stop and hand over', async () => {
    const { r, turn, run } = await backgroundRun();
    await r.module.runs.progress(run, { fraction: 0.25, message: 'A quarter' });
    const started = Date.now();
    const { settled } = await r.module.runs.start(input(turn, 'hub/run_wait', { run, timeout: 120 }, 'wait'));
    const answer = await settled;
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(answer).toMatchObject({ status: 'done', result: { status: 'running', progress: { fraction: 0.25, message: 'A quarter' } } });
    expect(answer).toMatchObject({ result: { note: matching(/background-result.*end your turn/) } });
  });

  it('refuses to check on the same running run again and again in one turn', async () => {
    const { r, turn, run } = await backgroundRun();
    const outcomes = [];
    for (let i = 0; i <= RUN_CHECKS; i++) {
      const fnName = i % 2 === 0 ? 'hub/run_status' : 'hub/run_wait';
      outcomes.push(await (await r.module.runs.start(input(turn, fnName, fnName === 'hub/run_wait' ? { run, timeout: 10 } : { run }, `check-${String(i)}`))).settled);
    }
    expect(outcomes.slice(0, RUN_CHECKS).map((o) => o.status)).toEqual(Array.from({ length: RUN_CHECKS }, () => 'done'));
    expect(outcomes[RUN_CHECKS]).toMatchObject({ status: 'failed', error: { message: matching(/^Not checked: .*end your turn now\.$/) } });
  });

  it('answers a run that already ended at once, however often it is asked', async () => {
    const { r, turn, run, finish } = await backgroundRun();
    finish({ status: 'failed', error: { class: 'fatal', message: 'disk gone' } });
    await until(async () => (await r.module.runs.get(run))?.status === 'failed', 'the read to fail');
    for (let i = 0; i <= RUN_CHECKS; i++) {
      expect(await (await r.module.runs.start(input(turn, 'hub/run_wait', { run }, `ended-${String(i)}`))).settled).toEqual({ status: 'done', result: { status: 'failed', error: { class: 'fatal', message: 'disk gone' } } });
    }
  });
});
