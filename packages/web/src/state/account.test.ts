/** The clock-skew check: this device's clock against the hub's, warned past a minute. */
import { describe, expect, it } from 'vitest';
import { fakeApi, fakeCaller } from '../test/fakes.ts';
import { AccountStore, skewOf, skewWords, warnClock } from './account.ts';
import { Problem } from './problems.ts';

describe('the clock-skew check', () => {
  it('reads the hub\'s clock halfway through the ask, and lets a minute go', () => {
    expect(skewOf(1_000_000, 1_000_500, 1_001_000)).toBeUndefined();
    expect(skewOf(1_000_000 + 59_000, 1_000_500, 1_001_000 + 59_000)).toBeUndefined();
    expect(skewOf(1_000_000 + 5 * 60_000, 1_000_500, 1_001_000 + 5 * 60_000)).toBe(5 * 60_000);
    expect(skewOf(1_000_000 - 2 * 3_600_000, 1_000_500, 1_001_000 - 2 * 3_600_000)).toBe(-2 * 3_600_000);
    expect(skewWords(5 * 60_000)).toBe('5 minutes ahead');
    expect(skewWords(-61_000)).toBe('1 minute behind');
    expect(skewWords(-2 * 3_600_000)).toBe('2 hours behind');
  });

  it('asks the hub, and warns once in a toast that stays when the device is off', async () => {
    const hubNow = Date.parse('2026-03-08T07:00:00Z');
    const account = new AccountStore({ ...fakeApi().auth, hubClock: fakeCaller<'hubClock'>(() => Promise.resolve({ now: hubNow })) });
    // a device an hour ahead (its zone's clocks changed but its own didn't)
    expect(await account.clockSkew(() => hubNow + 3_600_000)).toBe(3_600_000);
    expect(await account.clockSkew(() => hubNow + 10_000)).toBeUndefined();
    const shown: unknown[] = [];
    await warnClock({ clockSkew: () => Promise.resolve(-3 * 60_000) }, { push: (input) => { shown.push(input); return 1; } });
    expect(shown).toEqual([{ tone: 'warn', duration: 0, title: 'This device\'s clock is 3 minutes behind', body: 'Times may look wrong here. Set the device to set its clock automatically.' }]);
    await warnClock({ clockSkew: () => Promise.resolve(undefined) }, { push: (input) => { shown.push(input); return 1; } });
    expect(shown).toHaveLength(1);
  });
});

describe('your password and signed-in devices', () => {
  it('lists the devices, and keeps only this one once the password changed', async () => {
    const api = fakeApi().auth;
    const account = new AccountStore(api);
    await account.loadDevices();
    expect(account.devices.value.value?.map((device) => device.current)).toEqual([true, false]);
    const changed = await account.changePassword('old password', 'new password!');
    expect(changed).toEqual({ ok: true, value: { signedOut: 1 } });
    expect(api.changePassword.calls).toEqual([[{ current: 'old password', password: 'new password!' }]]);
    expect(account.devices.value.value?.map((device) => device.id)).toEqual(['aus_here']);
  });

  it('says why a change was refused, in the hub’s words, and keeps the list', async () => {
    const api = { ...fakeApi().auth, changePassword: fakeCaller<'changePassword'>(() => Promise.reject(new Problem('That isn’t your current password.'))) };
    const account = new AccountStore(api);
    await account.loadDevices();
    expect((await account.changePassword('wrong', 'new password!')).ok).toBe(false);
    expect(account.passwordChange.problem.value).toBe('That isn’t your current password.');
    expect(account.devices.value.value).toHaveLength(2);
  });

  it('signs one device out, or every other one', async () => {
    const api = fakeApi().auth;
    const account = new AccountStore(api);
    await account.loadDevices();
    const phone = account.devices.value.value?.[1];
    if (phone === undefined) throw new Error('no phone listed');
    expect(await account.signOutDevice(phone)).toBe(true);
    expect(api.signOutDevice.calls).toEqual([[{ device: 'aus_phone' }]]);
    expect(account.devices.value.value?.map((device) => device.id)).toEqual(['aus_here']);

    await account.loadDevices();
    expect(await account.signOutOthers()).toBe(1);
    expect(account.devices.value.value?.map((device) => device.id)).toEqual(['aus_here']);

    const failing = new AccountStore({ ...api, signOutOtherDevices: fakeCaller<'signOutOtherDevices'>(() => Promise.reject(new Error('offline'))) });
    expect(await failing.signOutOthers()).toBeUndefined();
    expect(failing.signingOut.problem.value).not.toBe('');
  });
});
