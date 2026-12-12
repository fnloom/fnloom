/**
 * The hub's capabilities and systems' audit entries (`system-audit.ts`): capabilities by name; an entry is published as
 * `system.audit` only on a hub with `audit.systems` (else answered `recorded: false`, `audit.export` alone too), with the run's person or the
 * system's actor as its caller, and a run not the system's own is refused.
 */
import { ActorId, CapabilitySet, LinkSession, QualifiedName, RunId, SystemName, TurnId, type ResolvedLimits } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { makeRun } from '../chat/testing.ts';
import { systemRow } from '../catalog/fixtures.ts';
import { RecordingBus, memoryLog, testStore } from '../testing.ts';
import { SystemAudit } from './system-audit.ts';

const TIMER = SystemName.parse('timer');
const ADA = ActorId.parse('act_ada');
const link = LinkSession.parse({ system: TIMER, instance: 'main', boot: 'b1' });
const LIMITS: ResolvedLimits = { priority: 'background', priorityFrom: { default: 'hub' }, turn: { cost: 5, time: 60_000 }, budgets: [] };
const entry = { action: 'task.state', target: { type: 'timer/task', id: 'tsk_1' }, actor: ADA, detail: { from: 'open', to: 'done' } };

async function world(capabilities: readonly string[]) {
  const store = await testStore();
  const bus = new RecordingBus();
  await store.table('systems').put(systemRow(TIMER, 'connected', { stage: 'live' }));
  const audit = new SystemAudit({ store: () => store, capabilities: () => new CapabilitySet(capabilities), bus: () => bus, clock: () => 1_000, log: memoryLog().log });
  return { store, bus, audit };
}

describe('hubCapabilities', () => {
  it('lists the hub’s capabilities by name', async () => {
    const w = await world(['store.sqlite', 'audit.export']);
    expect(w.audit.capabilities().capabilities).toEqual(expect.arrayContaining(['store.sqlite', 'audit.export']));
  });
});

describe('systemAudit', () => {
  it('publishes system.audit with the system’s actor outside a run, and the run’s person inside one, when the hub keeps systems’ entries', async () => {
    const w = await world(['audit.export', 'audit.systems']);
    expect(await w.audit.audit(link, { entry })).toEqual({ recorded: true });
    await w.store.table('turns').insert({ id: TurnId.parse('trn_1'), actor: ADA, user: { id: ADA, name: 'Ada', email: '', role: 'member', groups: [], timeZone: 'UTC', locale: 'en' }, time: { now: 1, timeZone: 'UTC', local: 'x' }, status: 'running', limits: LIMITS, cost: 0, errors: { max: 1 }, createdAt: 1 });
    await w.store.table('runs').insert(makeRun({ id: RunId.parse('run_1'), fn: QualifiedName.parse('timer/move'), turn: TurnId.parse('trn_1'), actor: ADA, status: 'running' }));
    expect(await w.audit.audit(link, { entry: { action: 'task.created', target: { type: 'timer/task', id: 'tsk_2' } }, run: RunId.parse('run_1') })).toEqual({ recorded: true });
    expect(w.bus.of('system.audit')).toEqual([
      { system: TIMER, instance: 'main', caller: 'act_timer', actor: ADA, action: 'task.state', target: { type: 'timer/task', id: 'tsk_1' }, detail: { from: 'open', to: 'done' }, at: 1_000 },
      { system: TIMER, instance: 'main', caller: ADA, run: 'run_1', action: 'task.created', target: { type: 'timer/task', id: 'tsk_2' }, at: 1_000 },
    ]);
    // another system's view of the run is refused
    await expect(w.audit.audit({ ...link, system: SystemName.parse('other') }, { entry, run: RunId.parse('run_1') })).rejects.toMatchObject({ status: 403 });
  });

  it('answers recorded: false, publishing nothing, on a hub without an audit log, or whose audit log keeps no systems’ entries', async () => {
    const w = await world(['store.sqlite']);
    expect(await w.audit.audit(link, { entry })).toEqual({ recorded: false });
    // an audit log without `audit.systems` (fnloom Pro's) drops systems' entries: the answer says so
    const pro = await world(['audit.export']);
    expect(await pro.audit.audit(link, { entry })).toEqual({ recorded: false });
    expect([...w.bus.of('system.audit'), ...pro.bus.of('system.audit')]).toEqual([]);
  });
});
