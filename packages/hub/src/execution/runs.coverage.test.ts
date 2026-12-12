/**
 * The run service's smaller doors, over the execution rig: a system's own work outside any run, waits on runs another
 * hub settles, result updates refused, the no-op answers for runs that don't exist or have settled, cost and token
 * sums, reopening and backgrounding, and resends for a name that can't be a system.
 */
import { fn, g } from '@fnloom/sdk';
import { MAIN_INSTANCE, RunId, SystemName, TurnId, type Json, type OutcomeWire, type QualifiedName, type Turn } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { systemRow } from '../catalog/fixtures.ts';
import type { RunInput } from './index.ts';
import { repairsOf } from './runs.ts';
import { ALICE, executionRig, until, type ExecutionRig } from './testing.ts';

const read = fn({ description: 'Read a file.', args: g.obj({ path: g.text() }), returns: g.text(), tags: ['read'] });
const NOPE = RunId.parse('run_nope');

let rig: ExecutionRig | undefined;
afterEach(async () => { await rig?.module.stop(); rig = undefined; });

async function started(): Promise<ExecutionRig> {
  const made = await executionRig();
  rig = made;
  made.catalog.add('fs', 'read', read);
  await made.module.start();
  return made;
}

const input = (turn: Turn, fnName: QualifiedName, args: Json, key = 'k'): RunInput => ({
  fn: fnName, args, turn: turn.id, key, actor: ALICE, caller: ALICE, priority: 'interactive', background: false, handlers: [],
});

/** A run on `fs` the system holds until the test lets it go. */
async function held(r: ExecutionRig) {
  const fs = r.connect('fs');
  let release: (outcome: OutcomeWire) => void = () => undefined;
  fs.behaviour.run = () => new Promise((resolve) => { release = resolve; });
  const turn = await r.turn();
  const started = await r.module.runs.start(input(turn, 'fs/read', { path: 'a' }));
  await until(async () => (await r.module.runs.get(started.run))?.status === 'running', 'the run to start');
  return { ...started, turn, release: (outcome: OutcomeWire) => { release(outcome); } };
}

describe('repairsOf', () => {
  it('names a string the model sent where an object was decoded as a JSON-string repair, at its path', () => {
    expect(repairsOf({ a: '{"b":1}', c: [1, '{}'] }, { a: { b: 1 }, c: [1, {}] })).toEqual([{ path: 'a', repair: 'json-string' }, { path: 'c.1', repair: 'json-string' }]);
    expect(repairsOf({ gone: 1 }, {})).toEqual([]);
    expect(repairsOf(1, 2)).toEqual([]);
  });
});

describe("a system's own work", () => {
  it('runs in a background turn of its own, as its actor', async () => {
    const r = await started();
    const fs = SystemName.parse('fs');
    await r.store.table('systems').put(systemRow('fs', 'connected'));
    const run = await r.module.runs.systemWork(fs, MAIN_INSTANCE);
    expect(run).toMatchObject({ fn: 'hub/system_calls', system: 'fs', instance: MAIN_INSTANCE, status: 'running', actor: 'act_fs', key: `system-calls:${run.id}` });
    const turn = await r.store.table('turns').get(run.turn);
    expect(turn).toMatchObject({ actor: 'act_fs', root: run.id, user: { name: 'fs', role: 'member' } });
    expect(await r.module.runs.get(run.id)).toMatchObject({ status: 'running' });
  });

  it('is refused for a system with no actor to act as', async () => {
    const r = await started();
    await expect(r.module.runs.systemWork(SystemName.parse('ghost'), MAIN_INSTANCE)).rejects.toMatchObject({ error: { code: 'not-found' } });
  });
});

describe('runs that are not there', () => {
  it('answer waits with a failure and leave everything else alone', async () => {
    const r = await started();
    expect(await r.module.runs.wait(NOPE)).toMatchObject({ status: 'failed', error: { code: 'not-found' } });
    expect(await r.module.runs.reopen(NOPE, {}, ALICE)).toBe(false);
    expect(await r.module.runs.background(NOPE)).toBe(false);
    expect(await r.module.runs.rearmTurn(TurnId.parse('trn_nope'))).toBe(0);
    await r.module.runs.resume(NOPE, ALICE);
    await r.module.runs.allow(NOPE, { cancel: false });
    await r.module.runs.undoWith(NOPE, { x: 1 });
    await r.module.runs.addCost(NOPE, 1);
    await r.module.runs.addTokens(NOPE, 10);
    await r.module.runs.progress(NOPE, { fraction: 0.5 });
    await r.module.runs.personWaitStarted(NOPE, 'question:1');
    await r.module.runs.checkWaiter(NOPE);
    await expect(r.module.runs.updateResult(NOPE, () => 'x', ALICE)).rejects.toMatchObject({ code: 'not-found' });
    expect(await r.store.table('runs').get(NOPE)).toBeUndefined();
    expect(r.bus.of('run.update')).toEqual([]);
  });

  it('resend nothing for a name that cannot be a system', async () => {
    const r = await started();
    await expect(r.module.runs.resend('Not A System!')).resolves.toBeUndefined();
    await expect(r.module.runs.takeOver(['Not A System!'])).resolves.toBeUndefined();
  });
});

describe('a running run', () => {
  it('adds costs and tokens up, ignoring nothing-sums, and publishes the cost', async () => {
    const r = await started();
    const { run, release, settled } = await held(r);
    await r.module.runs.addCost(run, 0.25);
    await r.module.runs.addCost(run, 0);
    await r.module.runs.addTokens(run, 40);
    await r.module.runs.addTokens(run, 0);
    await r.module.runs.addTokens(run, 2);
    expect(await r.module.runs.get(run)).toMatchObject({ cost: 0.25, totalCost: 0.25, tokens: 42 });
    expect(r.bus.of('run.update').filter((u) => u.run === run && u.update.type === 'cost')).toEqual([expect.objectContaining({ update: { type: 'cost', cost: 0.25, total: 0.25 } })]);
    release({ status: 'done', result: 'ok' });
    await settled;
  });

  it('keeps the operations it allows and its undo, and refuses a result update until it is done', async () => {
    const r = await started();
    const { run, release, settled } = await held(r);
    await r.module.runs.allow(run, { background: true });
    await r.module.runs.undoWith(run, { path: 'a' });
    expect(await r.module.runs.get(run)).toMatchObject({ allowed: { background: true }, undo: { path: 'a' } });
    await expect(r.module.runs.updateResult(run, () => 'x', ALICE)).rejects.toMatchObject({ code: 'not-done' });
    // a reopen is for failed and cancelled runs only
    expect(await r.module.runs.reopen(run, {}, ALICE)).toBe(false);
    release({ status: 'done', result: 'ok' });
    await settled;
    // settled: nothing more is allowed
    await r.module.runs.allow(run, { cancel: false });
    expect((await r.module.runs.get(run))?.allowed.background).toBe(true);
  });

  it('goes to the background when allowed, answering its wait with `background`', async () => {
    const r = await started();
    const { run, release, settled } = await held(r);
    await r.module.runs.allow(run, { background: false });
    expect(await r.module.runs.background(run)).toBe(false);
    await r.module.runs.allow(run, { background: true });
    expect(await r.module.runs.background(run)).toBe(true);
    expect(await settled).toEqual({ status: 'background', run });
    expect(await r.module.runs.wait(run)).toEqual({ status: 'background', run });
    expect(r.bus.of('run.update').some((u) => u.run === run && u.update.type === 'background')).toBe(true);
    release({ status: 'done', result: 'ok' });
    await until(async () => (await r.module.runs.get(run))?.status === 'done', 'the run to finish');
  });
});

describe('waits on a run another hub settles', () => {
  it('are answered when a check finds it settled in the store', async () => {
    const r = await started();
    const { run, release } = await held(r);
    const waited = r.module.runs.wait(run);
    // still running: the check leaves the wait open
    await r.module.runs.checkWaiters();
    await r.store.table('runs').update(run, { status: 'done', outcome: { status: 'done', result: 'there' } });
    await r.module.runs.checkWaiter(run);
    expect(await waited).toEqual({ status: 'done', result: 'there' });
    release({ status: 'done', result: 'ok' });
  });

  it('are answered with `background` when the other hub sent it there', async () => {
    const r = await started();
    const { run, release } = await held(r);
    const waited = r.module.runs.wait(run);
    await r.store.table('runs').update(run, { background: true });
    await r.module.runs.checkWaiters();
    expect(await waited).toEqual({ status: 'background', run });
    release({ status: 'done', result: 'ok' });
  });
});

describe('a failed run', () => {
  it('reopens with what to resume from, its outcome cleared', async () => {
    const r = await started();
    const fs = r.connect('fs');
    fs.behaviour.run = () => Promise.resolve({ status: 'failed', error: { class: 'fatal', message: 'broken' } });
    const turn = await r.turn();
    const { run, settled } = await r.module.runs.start(input(turn, 'fs/read', { path: 'a' }));
    expect(await settled).toMatchObject({ status: 'failed' });
    fs.behaviour.run = () => Promise.resolve({ status: 'done', result: 'second time' });
    expect(await r.module.runs.reopen(run, { at: 3 }, ALICE)).toBe(true);
    await until(async () => (await r.module.runs.get(run))?.status === 'done', 'the reopened run to finish');
    expect(await r.module.runs.get(run)).toMatchObject({ resume: { at: 3 }, outcome: { status: 'done', result: 'second time' } });
  });
});

describe('deadlines', () => {
  it('re-arm a turn’s running runs, telling their system the new deadline, and hold while a person is waited on', async () => {
    const r = await started();
    const { run, turn, release, settled } = await held(r);
    expect(await r.module.runs.rearmTurn(turn.id)).toBe(1);
    await until(() => r.records.some((rec) => rec.msg === 'run.turn-rearmed'), 'the re-arm');
    // a question the run asked: its turn pauses, and a second start for the same wait changes nothing
    await r.module.runs.personWaitStarted(run, 'question:1');
    await r.module.runs.personWaitStarted(run, 'question:1');
    r.time.now += 5_000;
    expect(await r.module.runs.personWaitEnded('question:1')).toBe(5_000);
    expect(await r.module.runs.personWaitEnded('question:1')).toBeUndefined();
    expect(await r.module.runs.get(run)).toMatchObject({ waited: 5_000 });
    expect((await r.store.table('turns').get(turn.id))?.waited).toBe(5_000);
    release({ status: 'done', result: 'ok' });
    await settled;
  });
});

describe('result updates', () => {
  it('run one at a time: a refused one does not hold up the next', async () => {
    const r = await started();
    r.connect('fs');
    const turn = await r.turn();
    const { run, settled } = await r.module.runs.start(input(turn, 'fs/read', { path: 'a' }));
    await settled;
    const first = r.module.runs.updateResult(run, () => { throw new Error('bad update'); }, ALICE);
    const second = r.module.runs.updateResult(run, (current) => `${JSON.stringify(current)}!`, ALICE);
    await expect(first).rejects.toThrow('bad update');
    await expect(second).resolves.toMatchObject({ result: '{"echo":{"path":"a"}}!' });
  });
});
