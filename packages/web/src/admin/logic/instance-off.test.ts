import { ActorId, type InstanceView } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { installed, systemView, T0 } from '../test/fakes.ts';
import { instanceView } from '../test/build2.ts';
import { instanceLook, offText, switchHelp } from './instances.ts';
import { OFF_LOOK, SYSTEM_STATUS_LOOK, offInstances, systemActions, systemLook } from './systems.ts';

const ADA = ActorId.parse('act_ada');
const off = (view: InstanceView): InstanceView => ({ ...view, status: 'disconnected', off: { by: ADA, at: T0 - 60_000 } });

describe('an instance turned off by an admin', () => {
  it('reads "Off (by an admin)" in place of its status, with who and when', () => {
    expect(instanceLook(instanceView())).toBe(SYSTEM_STATUS_LOOK.connected);
    expect(instanceLook(off(instanceView()))).toBe(OFF_LOOK);
    expect(OFF_LOOK.word).toBe('Off (by an admin)');
    expect(offText(instanceView(), T0, () => 'Ada')).toBe('');
    expect(offText(off(instanceView()), T0, () => 'Ada')).toMatch(/^Turned off by Ada /);
  });

  it('says what the switch does by where it runs', () => {
    expect(switchHelp(instanceView({ installed: installed() }))).toMatch(/stops its process/);
    expect(switchHelp(off(instanceView({ installed: installed() })))).toMatch(/won’t start with the hub/);
    expect(switchHelp(instanceView())).toMatch(/asks it to stop/);
    expect(switchHelp(off(instanceView()))).toMatch(/start it again where it runs/);
  });

  it('marks a system off when every instance is, and offers no Start then', () => {
    const one = systemView({ status: 'disconnected', installed: installed({ status: 'stopped' }), instances: [off(instanceView())] });
    expect(systemLook(one)).toBe(OFF_LOOK);
    expect(systemActions(one).has('start')).toBe(false);
    const fleet = systemView({ instances: [instanceView(), off(instanceView({ instance: 'laptop' }))] });
    expect(offInstances(fleet)).toEqual({ off: 1, of: 2 });
    expect(systemLook(fleet)).toBe(SYSTEM_STATUS_LOOK[fleet.status]);
    expect(systemActions(systemView({ status: 'disconnected', installed: installed({ status: 'stopped' }), instances: [instanceView()] })).has('start')).toBe(true);
  });
});
