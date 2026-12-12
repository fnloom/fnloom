/** The owner-runs endpoints on the hub link (`owner-runs.ts`): each body handed to its `OwnerRuns` method as the asking system. */
import { LinkSession, QualifiedName, RunId, SystemName } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { fake } from '../api/testing/rig.ts';
import { linkPayload } from '../testing.ts';
import { ownerRunHandlers, type OwnerRuns } from './owner-runs.ts';

/** A fake's answer or a body, read as the type the endpoint takes (the fake records it and hands it back). */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- see above
const marker = <T>(value: unknown): T => value as T;

const link = LinkSession.parse({ system: SystemName.parse('timer'), instance: 'main', boot: 'b1' });

describe('the owner-runs link handlers', () => {
  it('hand each endpoint’s body to its method, with the asking system’s link', async () => {
    const calls: Array<readonly [string, readonly unknown[]]> = [];
    const runs = fake<OwnerRuns>('runs', {
      kindFns: (...args) => { calls.push(['kindFns', args]); return Promise.resolve(marker({ fns: [] })); },
      start: (...args) => { calls.push(['start', args]); return Promise.resolve(marker({ run: RunId.parse('run_1') })); },
      notifyOwner: (...args) => { calls.push(['notifyOwner', args]); return Promise.resolve(); },
      notify: (...args) => { calls.push(['notify', args]); return Promise.resolve(); },
    });
    const handlers = ownerRunHandlers(runs);
    const kind = marker<Parameters<OwnerRuns['kindFns']>[1]>({ kind: QualifiedName.parse('timer/schedule') });
    await expect(handlers.kindFns(linkPayload(kind, link))).resolves.toEqual({ fns: [] });
    const start = marker<Parameters<OwnerRuns['start']>[1]>({ fn: QualifiedName.parse('timer/tick'), args: {} });
    await expect(handlers.startRun(linkPayload(start, link))).resolves.toEqual({ run: 'run_1' });
    const notice = { title: 'Done', body: 'It ran.' };
    await handlers.notifyOwner(linkPayload({ fn: QualifiedName.parse('timer/tick'), notice }, link));
    await handlers.notify(linkPayload({ run: RunId.parse('run_1'), notice }, link));
    expect(calls).toEqual([
      ['kindFns', [link, kind]], ['start', [link, start]], ['notifyOwner', [link, 'timer/tick', notice]], ['notify', [link, 'run_1', notice]],
    ]);
  });
});
