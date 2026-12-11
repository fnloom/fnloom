/** The clock-skew check: this device's clock against the hub's, warned past a minute. */
import { describe, expect, it } from 'vitest';
import { fakeApi, fakeCaller } from '../test/fakes.ts';
import { AccountStore, skewOf, skewWords, warnClock } from './account.ts';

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
