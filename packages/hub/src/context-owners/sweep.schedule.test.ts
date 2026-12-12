/**
 * The sweep on its schedule (`sweep.ts`): each group whose sweep is due runs for its managers, once until it is due
 * again, never two runs at once; a sweep stopped before it went through every item says so; and the hourly timer
 * stops when asked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActorId, SystemName, type UserActor } from '@fnloom/core';
import { ALICE, HUB_ACTOR, resourcesRig } from '../resources/testing.ts';
import { RuleDecider } from '../questions/testing.ts';
import type { Asking } from '../resources/index.ts';

type Rig = Awaited<ReturnType<typeof resourcesRig>>;

const ADMIN = ActorId.parse('act_admin');
const admin: Asking = { actor: ADMIN };
const DAY = 86_400_000;

function person(id: ActorId, name: string, role: UserActor['role'] = 'member'): UserActor {
  return { id, kind: 'user', name, email: `${name.toLowerCase()}@example.test`, role, about: '', createdAt: 0, disabled: false };
}

let r: Rig;
beforeEach(async () => {
  r = await resourcesRig({ owners: true });
  await r.store.table('actors').put(person(ALICE, 'Alice'));
  await r.store.table('actors').put(person(ADMIN, 'Ada', 'admin'));
  await r.store.table('actors').put({ id: HUB_ACTOR, kind: 'system', system: SystemName.parse('hub'), name: 'hub', about: '', createdAt: 0, disabled: false });
  r.decisions.decider = new RuleDecider(() => 0.1);
  await r.context.remember({ text: 'Visitors park in bay C.', scope: 'everyone' }, admin);
});
afterEach(() => { vi.useRealTimers(); });

describe('the scheduled sweep', () => {
  it('runs each group whose sweep is due, once until it is due again', async () => {
    const signal = new AbortController().signal;
    expect(await r.sweep.scheduled(signal)).toBe(0);
    await r.owners.updateGroup({ id: 'shared', sweep: { every: 7 } }, admin);
    expect(await r.sweep.scheduled(signal)).toBe(1);
    const swept = await r.store.table('contextGroups').get('shared');
    expect(swept?.sweep).toMatchObject({ every: 7, lastAt: r.time.now });
    // not due again until a week has gone by
    expect(await r.sweep.scheduled(signal)).toBe(0);
    r.time.now += 7 * DAY;
    expect(await r.sweep.scheduled(signal)).toBe(1);
  });

  it('never runs twice at once', async () => {
    await r.owners.updateGroup({ id: 'shared', sweep: { every: 1 } }, admin);
    const signal = new AbortController().signal;
    const [a, b] = await Promise.all([r.sweep.scheduled(signal), r.sweep.scheduled(signal)]);
    expect([a, b].sort()).toEqual([0, 1]);
  });

  it('says when it was stopped before it went through every item', async () => {
    const stopped = new AbortController();
    stopped.abort();
    const summary = await r.sweep.sweep({ groups: ['shared'], since: 'all' }, admin, stopped.signal);
    expect(summary.items).toBeGreaterThan(0);
    expect(summary.problem).toBe('The sweep was stopped before it went through every item.');
  });

  it('looks every hour until it is stopped', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const scheduled = vi.spyOn(r.sweep, 'scheduled').mockResolvedValue(0);
    const stop = r.sweep.start();
    vi.advanceTimersByTime(60 * 60_000);
    expect(scheduled).toHaveBeenCalledTimes(1);
    stop();
    stop();
    vi.advanceTimersByTime(3 * 60 * 60_000);
    expect(scheduled).toHaveBeenCalledTimes(1);
  });
});
