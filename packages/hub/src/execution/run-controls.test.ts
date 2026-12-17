/**
 * A person stopping a run from its own controls (`cancelTree`): the run, then every call still going under it, even
 * ones whose fn ignores its signal; who stopped it is marked on the run (`Run.stopped`), never on what stopped with it.
 * `activeUnder` finds what is going down the tree. A pause a person asked for is marked too, and resuming clears it.
 */
import { fn, g, hub } from '@fnloom/sdk';
import { type QualifiedName, type RunId, type Turn } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunInput } from './index.ts';
import { ALICE, executionRig, type ExecutionRig } from './testing.ts';

let rig: ExecutionRig;
afterEach(async () => { await rig.module.stop(); });

const input = (turn: Turn, name: QualifiedName, key: string, parent?: RunId): RunInput => ({
  fn: name, args: { run: 'run_x' }, turn: turn.id, key, actor: ALICE, caller: ALICE, priority: 'interactive', background: false, handlers: [],
  ...(parent === undefined ? {} : { parent }),
});

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out');
}

describe('stopping a run with what it started', () => {
  it('stops the run and its calls still going, even a hub fn that ignores its signal, and marks who stopped it', async () => {
    rig = await executionRig();
    rig.catalog.add('hub', 'run_status', fn({ description: 'Status.', args: hub.fns.run_status.args, returns: hub.fns.run_status.returns, tags: ['read'] }));
    // never ends on its own, and never looks at its signal
    rig.module.hubFns.register(hub.fns.run_status, () => new Promise(() => undefined));
    await rig.module.start();
    const turn = await rig.turn();
    const runs = rig.module.runs;
    const parent = await runs.start(input(turn, 'hub/run_status', 'parent'));
    await until(async () => (await runs.get(parent.run))?.status === 'running');
    const child = await runs.start(input(turn, 'hub/run_status', 'child', parent.run));
    const grandchild = await runs.start(input(turn, 'hub/run_status', 'grandchild', child.run));
    await until(async () => (await runs.get(grandchild.run))?.status === 'running');

    expect((await runs.activeUnder(parent.run)).map((run) => run.id)).toEqual([child.run, grandchild.run]);
    expect(await runs.cancelTree(parent.run, ALICE)).toEqual({ accepted: true, children: 2 });
    expect(await parent.settled).toMatchObject({ status: 'cancelled' });
    expect(await child.settled).toMatchObject({ status: 'cancelled' });
    expect(await grandchild.settled).toMatchObject({ status: 'cancelled' });
    expect((await runs.get(parent.run))?.stopped).toEqual({ by: ALICE, at: rig.time.now, action: 'cancel' });
    // what stopped with it was stopped by the hub, not by the person's own hand
    expect((await runs.get(child.run))?.stopped).toBeUndefined();
    expect(await runs.activeUnder(parent.run)).toEqual([]);
    // a run that has finished stops nothing more
    expect(await runs.cancelTree(parent.run, ALICE)).toEqual({ accepted: false, reason: 'The run has already finished.', children: 0 });
  });

  it('marks a pause a person asked for, and clears it when the run is resumed', async () => {
    rig = await executionRig();
    const system = rig.connect('fs');
    rig.catalog.add('fs', 'sync', fn({ description: 'Sync.', args: g.obj({ run: g.text() }), returns: g.text(), resume: g.obj({ at: g.num() }), tags: ['read'] }));
    system.behaviour.run = () => new Promise(() => undefined);
    await rig.module.start();
    const turn = await rig.turn();
    const runs = rig.module.runs;
    const started = await runs.start(input(turn, 'fs/sync', 'sync'));
    await until(async () => (await runs.get(started.run))?.status === 'running');
    // the system settles a paused run itself; the person's pause is marked once the hub accepted it
    expect(await runs.pause(started.run, ALICE, { person: true })).toEqual({ accepted: true });
    await runs.settle(started.run, { status: 'paused', resume: { at: 3 } });
    expect((await runs.get(started.run))?.stopped).toMatchObject({ by: ALICE, action: 'pause' });
    await runs.resume(started.run, ALICE);
    const resumed = await runs.get(started.run);
    expect(resumed?.status).not.toBe('paused');
    expect(resumed?.stopped).toBeUndefined();
    // a pause asked without a person's hand (a caller pausing its call) leaves no mark
    const other = await runs.start(input(turn, 'fs/sync', 'other'));
    await until(async () => (await runs.get(other.run))?.status === 'running');
    expect(await runs.pause(other.run, ALICE)).toEqual({ accepted: true });
    await runs.settle(other.run, { status: 'paused', resume: { at: 4 } });
    expect((await runs.get(other.run))?.stopped).toBeUndefined();
  });
});
