/** Relative dates resolve to plain values in the person's time zone, and only fill the arg types they yield. */
import { RELATIVE_DATE_EXPRS, type RelativeDate } from './spec.ts';
import { describe, expect, it } from 'vitest';
import { relativeDatesFor, resolveArgValue, resolveDateText, resolveRelative } from './relative-dates.ts';

// a Sunday, 23:30 in UTC: already Monday in Tokyo
const NOW = new Date('2026-03-29T23:30:00Z');

describe('relative dates', () => {
  it('resolves every listed expression', () => {
    const utc = Object.fromEntries(RELATIVE_DATE_EXPRS.map((expr) => [expr, resolveRelative(expr, NOW, 'UTC')]));
    expect(utc).toEqual({
      'today': '2026-03-29', 'today-1d': '2026-03-28', 'today+1d': '2026-03-30', 'today-7d': '2026-03-22', 'today-30d': '2026-02-27', 'today+7d': '2026-04-05',
      'startOf(week)': '2026-03-23', 'endOf(week)': '2026-03-29', 'startOf(month)': '2026-03-01', 'endOf(month)': '2026-03-31',
      'startOf(month,today-1mo)': '2026-02-01', 'startOf(quarter)': '2026-01-01', 'startOf(year)': '2026-01-01',
      'now': '2026-03-29T23:30:00.000Z', 'now-1h': '2026-03-29T22:30:00.000Z', 'now-24h': '2026-03-28T23:30:00.000Z',
    } satisfies Record<RelativeDate, string>);
  });

  it('counts days in the person\'s time zone', () => {
    expect(resolveRelative('today', NOW, 'Asia/Tokyo')).toBe('2026-03-30');
    expect(resolveRelative('startOf(week)', NOW, 'Asia/Tokyo')).toBe('2026-03-30');
    expect(resolveRelative('startOf(month,today-1mo)', new Date('2026-03-31T12:00:00Z'), 'UTC')).toBe('2026-02-01');
    expect(() => resolveRelative('today', NOW, 'Mars/Olympus')).toThrow(/not a time zone/);
  });

  it('offers days for date args and instants for timestamps, and passes literals through', () => {
    expect(relativeDatesFor('date')).toContain('startOf(month)');
    expect(relativeDatesFor('date')).not.toContain('now');
    expect(relativeDatesFor('timestamp')).toEqual(['now', 'now-1h', 'now-24h']);
    expect(relativeDatesFor('text')).toEqual([]);
    expect(resolveArgValue({ literal: 3 }, NOW, 'UTC')).toBe(3);
    expect(resolveArgValue({ relative: 'today' }, NOW, 'UTC')).toBe('2026-03-29');
  });
});

describe('relative dates on the person\'s calendar', () => {
  it('moves now by calendar days in the person\'s zone: yesterday at this time, 23 or 25 hours across a DST change', () => {
    // New York springs forward on 8 March 2026: 9:00 on the 9th (EDT) back a day is 9:00 on the 8th (EDT), 24 hours;
    // back two days is 9:00 on the 7th (EST), 47 hours
    const monday = new Date('2026-03-09T13:00:00Z');
    expect(resolveDateText('now-1d', monday, 'America/New_York')).toBe('2026-03-08T13:00:00.000Z');
    expect(resolveDateText('now-2d', monday, 'America/New_York')).toBe('2026-03-07T14:00:00.000Z');
    // London falls back at 01:00 UTC on 25 October 2026: noon on the 26th back a day is noon GMT on the 25th (24 hours);
    // back a week is noon BST on the 19th (169 hours)
    const after = new Date('2026-10-26T12:00:00Z');
    expect(resolveDateText('now-1d', after, 'Europe/London')).toBe('2026-10-25T12:00:00.000Z');
    expect(resolveDateText('now-1w', after, 'Europe/London')).toBe('2026-10-19T11:00:00.000Z');
    // in UTC a day is 24 hours, and hours are always the clock's
    expect(resolveDateText('now-1d', after, 'UTC')).toBe('2026-10-25T12:00:00.000Z');
    expect(resolveDateText('now-24h', after, 'Europe/London')).toBe('2026-10-25T12:00:00.000Z');
    // a time a spring-forward skips moves past the gap: 2:30 on 8 March doesn't happen in New York, 3:30 EDT does
    expect(resolveDateText('now-1d', new Date('2026-03-09T06:30:00Z'), 'America/New_York')).toBe('2026-03-08T07:30:00.000Z');
    expect(() => resolveDateText('now-1d', after, 'Mars/Olympus')).toThrow(/not a time zone/);
  });

  it('starts weeks on the person\'s first day of the week', () => {
    // Wednesday 1 April 2026
    const wednesday = new Date('2026-04-01T12:00:00Z');
    expect(resolveRelative('startOf(week)', wednesday, 'UTC')).toBe('2026-03-30');
    expect(resolveRelative('startOf(week)', wednesday, 'UTC', 7)).toBe('2026-03-29');
    expect(resolveRelative('endOf(week)', wednesday, 'UTC', 7)).toBe('2026-04-04');
    expect(resolveRelative('startOf(week)', wednesday, 'UTC', 6)).toBe('2026-03-28');
    // on the first day itself, the week starts that day
    expect(resolveRelative('startOf(week)', new Date('2026-03-29T12:00:00Z'), 'UTC', 7)).toBe('2026-03-29');
    expect(resolveArgValue({ relative: 'startOf(week)' }, wednesday, 'UTC', 7)).toBe('2026-03-29');
  });
});
