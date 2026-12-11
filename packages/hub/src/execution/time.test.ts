/** The person's time and place across zones, offsets that aren't whole hours, and daylight saving changes. */
import { dayStartIn, periodStart } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { clockSkew, defaultPlace, devicePatch, formatsText, placeOf, setHubPlace, timeInfo, weekday } from './time.ts';

const at = (iso: string): number => Date.parse(iso);

describe('timeInfo across zones', () => {
  it('gives the local time with its offset, half and three-quarter hours too', () => {
    const now = at('2026-12-11T12:00:00Z');
    expect(timeInfo(now, 'America/New_York').local).toBe('2026-12-11T07:00:00-05:00');
    expect(timeInfo(now, 'Asia/Kolkata').local).toBe('2026-12-11T17:30:00+05:30');
    expect(timeInfo(now, 'Pacific/Chatham').local).toBe('2026-12-12T01:45:00+13:45');
    expect(timeInfo(now, 'Europe/London').local).toBe('2026-12-11T12:00:00+00:00');
    expect(weekday(now, 'Pacific/Chatham')).toBe('Saturday');
  });

  it('follows daylight saving on the day it changes', () => {
    // New York springs forward at 2am on 8 March 2026 and falls back at 2am on 1 November 2026
    expect(timeInfo(at('2026-03-08T06:59:00Z'), 'America/New_York').local).toBe('2026-03-08T01:59:00-05:00');
    expect(timeInfo(at('2026-03-08T07:00:00Z'), 'America/New_York').local).toBe('2026-03-08T03:00:00-04:00');
    expect(timeInfo(at('2026-11-01T05:30:00Z'), 'America/New_York').local).toBe('2026-11-01T01:30:00-04:00');
    expect(timeInfo(at('2026-11-01T06:30:00Z'), 'America/New_York').local).toBe('2026-11-01T01:30:00-05:00');
    // London on 29 March 2026
    expect(timeInfo(at('2026-03-29T01:30:00Z'), 'Europe/London').local).toBe('2026-03-29T02:30:00+01:00');
  });

  it('reads an unknown zone as UTC', () => {
    expect(timeInfo(0, 'Mars/Olympus').timeZone).toBe('UTC');
  });
});

describe('dayStartIn', () => {
  it('is midnight in the zone, not on the server', () => {
    const now = at('2026-12-11T03:00:00Z');
    expect(dayStartIn(now, 'UTC')).toBe(at('2026-12-11T00:00:00Z'));
    // 10pm the evening before in New York
    expect(dayStartIn(now, 'America/New_York')).toBe(at('2026-12-10T05:00:00Z'));
    expect(dayStartIn(now, 'Asia/Kolkata')).toBe(at('2026-12-10T18:30:00Z'));
    expect(dayStartIn(now, 'Pacific/Chatham')).toBe(at('2026-12-10T10:15:00Z'));
    expect(dayStartIn(now, 'Europe/London')).toBe(at('2026-12-11T00:00:00Z'));
  });

  it('takes the offset midnight had on a daylight saving day', () => {
    // afternoon after New York fell back: midnight was still daylight time (-4)
    expect(dayStartIn(at('2026-11-01T20:00:00Z'), 'America/New_York')).toBe(at('2026-11-01T04:00:00Z'));
    // afternoon after it sprang forward: midnight was standard time (-5)
    expect(dayStartIn(at('2026-03-08T20:00:00Z'), 'America/New_York')).toBe(at('2026-03-08T05:00:00Z'));
    expect(dayStartIn(at('2026-03-29T12:00:00Z'), 'Europe/London')).toBe(at('2026-03-29T00:00:00Z'));
  });

  it('starts a day whose midnight is skipped at the change', () => {
    // Santiago springs forward at midnight on 6 September 2026: the day starts at 01:00 (-03), 04:00 UTC
    expect(dayStartIn(at('2026-09-06T15:00:00Z'), 'America/Santiago')).toBe(at('2026-09-06T04:00:00Z'));
  });

  it('is UTC for a zone it doesn\'t know', () => {
    expect(dayStartIn(at('2026-12-11T03:00:00Z'), 'Nowhere/Land')).toBe(at('2026-12-11T00:00:00Z'));
  });

  it('starts spending\'s "today" in the viewer\'s zone', () => {
    const now = at('2026-12-11T03:00:00Z');
    expect(periodStart('today', now, 'America/Los_Angeles')).toBe(at('2026-12-10T08:00:00Z'));
    expect(periodStart('today', now)).toBe(at('2026-12-11T00:00:00Z'));
  });

  it('keeps spending\'s week and month rolling, whatever the zone and across a daylight saving change', () => {
    // New York falls back on 1 November 2026: the last 7 days are still 7 × 24 hours, not a calendar week
    const now = at('2026-11-04T15:00:00Z');
    for (const zone of ['UTC', 'America/New_York', 'Asia/Tokyo']) {
      expect(periodStart('week', now, zone)).toBe(at('2026-10-28T15:00:00Z'));
      expect(periodStart('month', now, zone)).toBe(at('2026-10-05T15:00:00Z'));
      expect(periodStart('all', now, zone)).toBeUndefined();
    }
  });
});

describe('clockSkew', () => {
  it('lets a minute go, and doesn\'t count the trip against the browser', () => {
    const hub = Date.parse('2026-12-11T12:00:00Z');
    expect(clockSkew(hub + 30_000, hub)).toBeUndefined();
    expect(clockSkew(hub + 5 * 60_000, hub)).toBe(5 * 60_000);
    expect(clockSkew(hub - 2 * 3_600_000, hub)).toBe(-2 * 3_600_000);
    // read 90 s before the hub got it, on a slow trip of up to 2 minutes: not wrong
    expect(clockSkew(hub - 90_000, hub, 120_000)).toBeUndefined();
  });
});

describe('placeOf', () => {
  afterEach(() => { setHubPlace({ timeZone: 'UTC' }); });

  it('takes the browser, then the profile, then the hub default', () => {
    setHubPlace({ timeZone: 'Europe/London', locale: 'en-GB' });
    expect(placeOf({}, undefined)).toEqual({ timeZone: 'Europe/London', locale: 'en-GB' });
    expect(placeOf({ timeZone: 'Asia/Kolkata', locale: 'en-IN' }).timeZone).toBe('Asia/Kolkata');
    expect(placeOf({ timeZone: 'Asia/Kolkata' }, { timeZone: 'America/New_York', locale: 'en-US', hourCycle: 'h12', weekStart: 7 }))
      .toEqual({ timeZone: 'America/New_York', locale: 'en-US', hourCycle: 'h12', weekStart: 7 });
  });

  it('keeps what the person set by hand over any browser', () => {
    const profile = { timeZone: 'Pacific/Chatham', locale: 'en-NZ', hourCycle: 'h23' as const, placeSource: 'manual' as const };
    expect(placeOf(profile, { timeZone: 'America/New_York', locale: 'en-US', hourCycle: 'h12' })).toEqual({ timeZone: 'Pacific/Chatham', locale: 'en-NZ', hourCycle: 'h23' });
  });

  it('skips a zone the platform doesn\'t know', () => {
    expect(placeOf({ timeZone: 'Asia/Kolkata' }, { timeZone: 'Bad/Zone', locale: 'en' }).timeZone).toBe('Asia/Kolkata');
    expect(placeOf({}, { timeZone: 'Bad/Zone', locale: 'en' }).timeZone).toBe(defaultPlace().timeZone);
  });

  it('falls back to UTC for an unknown hub zone', () => {
    expect(setHubPlace({ timeZone: 'Bad/Zone' }).timeZone).toBe('UTC');
  });
});

describe('devicePatch', () => {
  const device = { timeZone: 'Asia/Kolkata', locale: 'en-IN', hourCycle: 'h12' as const, weekStart: 1 };

  it('keeps a browser that moved', () => {
    expect(devicePatch({ timeZone: 'America/New_York', locale: 'en-US' }, device)).toEqual(device);
  });

  it('changes nothing when nothing moved, when set by hand, or for an unknown zone', () => {
    expect(devicePatch(device, device)).toBeUndefined();
    expect(devicePatch({ placeSource: 'manual', timeZone: 'Europe/London' }, device)).toBeUndefined();
    expect(devicePatch({}, { ...device, timeZone: 'Bad/Zone' })).toBeUndefined();
  });

  it('keeps known formats when an older browser can\'t say them', () => {
    expect(devicePatch(device, { timeZone: 'Asia/Kolkata', locale: 'en-IN' })).toBeUndefined();
  });
});

describe('formatsText', () => {
  it('says how the person reads times, once more than the locale is known', () => {
    expect(formatsText({ timeZone: 'UTC', locale: 'en-US' })).toBeUndefined();
    expect(formatsText({ timeZone: 'UTC', locale: 'en-GB', hourCycle: 'h23', weekStart: 1 })).toBe('en-GB, 24-hour clock, week starts Monday');
    expect(formatsText({ timeZone: 'UTC', locale: 'en-US', weekStart: 7 })).toBe('en-US, week starts Sunday');
  });
});
