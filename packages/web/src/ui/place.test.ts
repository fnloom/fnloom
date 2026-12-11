/** The person's own zone, clock and first day of the week in what the app formats; "yesterday" is the calendar day. */
import { afterEach, describe, expect, it } from 'vitest';
import { dayLabel } from '../chat/logic/thread.ts';
import { cacheMissLabel } from '../chat/logic/format.ts';
import { fullTime, relativeTime } from './format.ts';
import { calendarDay, dateOptions, daysBetween, personFormats, setPersonFormats, weekStart } from './place.ts';

const at = (iso: string): number => Date.parse(iso);

afterEach(() => { setPersonFormats(undefined); });

describe('the person\'s formats', () => {
  it('take only what they set by hand; following the browser leaves the browser\'s', () => {
    setPersonFormats({ timeZone: 'Asia/Tokyo', hourCycle: 'h23', weekStart: 7, placeSource: 'device' });
    expect(personFormats()).toEqual({});
    setPersonFormats({ timeZone: 'Asia/Tokyo', hourCycle: 'h23', weekStart: 7, placeSource: 'manual' });
    expect(personFormats()).toEqual({ timeZone: 'Asia/Tokyo', hourCycle: 'h23', weekStart: 7 });
    expect(dateOptions({ hour: 'numeric' })).toEqual({ hour: 'numeric', timeZone: 'Asia/Tokyo', hourCycle: 'h23' });
    // no clock for a date alone, and a zone asked for stays
    expect(dateOptions({ day: 'numeric', timeZone: 'UTC' })).toEqual({ day: 'numeric', timeZone: 'UTC' });
    expect(weekStart()).toBe(7);
    setPersonFormats({ timeZone: 'Mars/Olympus', placeSource: 'manual' });
    expect(personFormats()).toEqual({});
  });

  it('format times in their zone and clock', () => {
    setPersonFormats({ timeZone: 'America/New_York', hourCycle: 'h23', placeSource: 'manual' });
    expect(fullTime(at('2026-11-07T20:00:00Z'), 'en-US')).toContain('15:00');
    setPersonFormats({ timeZone: 'America/New_York', hourCycle: 'h12', placeSource: 'manual' });
    expect(fullTime(at('2026-11-07T20:00:00Z'), 'en-GB')).toMatch(/3:00\s?pm/i);
    expect(cacheMissLabel(at('2026-11-07T20:00:00Z'), at('2026-11-07T21:00:00Z'), 'en-US')).toMatch(/^3:00\s?PM$/);
  });

  it('say "yesterday" for the calendar day before, in their zone, across a daylight saving change', () => {
    // 00:30 on 2 November in Los Angeles (PST, the night after the clocks went back): 22:30 on the 1st is yesterday
    setPersonFormats({ timeZone: 'America/Los_Angeles', placeSource: 'manual' });
    const now = at('2026-11-02T08:30:00Z');
    expect(relativeTime(at('2026-11-02T06:30:00Z'), now)).toBe('yesterday');
    expect(dayLabel(at('2026-11-02T06:30:00Z'), now)).toBe('Yesterday');
    expect(relativeTime(at('2026-11-02T08:00:00Z'), now)).toBe('30m');
    // 01:00 PDT on 31 October is two calendar days back, though only 55 hours
    expect(relativeTime(at('2026-10-31T08:00:00Z'), now)).toBe('2d');
    expect(daysBetween(at('2026-10-31T08:00:00Z'), now)).toBe(2);
    // the same moments in Tokyo (17:30 and 15:30 on the 2nd): the same day
    setPersonFormats({ timeZone: 'Asia/Tokyo', placeSource: 'manual' });
    expect(relativeTime(at('2026-11-02T06:30:00Z'), now)).toBe('2h');
    expect(dayLabel(at('2026-11-02T06:30:00Z'), now)).toBe('Today');
    expect(calendarDay(at('2026-11-01T15:00:00Z'))).toBe('2026-11-02');
  });
});
