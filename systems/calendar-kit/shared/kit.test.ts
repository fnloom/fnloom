/**
 * The calendar kit on its own: RRULE text read, written, split for "this and following" and turned into Graph's
 * recurrence and back; free time and meeting times; the change cards and who each change tells; waiting out a busy
 * service.
 */
import { describe, expect, it } from 'vitest';
import { cardFor, changeProblem, toldBy, whenText } from './cards.ts';
import { freeSpans, mergeSpans, suggestTimes, workWindows, WORKDAY } from './free.ts';
import { sendRetrying } from './retry.ts';
import { RuleProblem, endBefore, formatRule, graphRecurrence, parseRule, restFrom, ruleDates, ruleOfGraph, untilBefore, untilDate, untilInstant } from './rrule.ts';
import { ianaZone } from './zones.ts';
import type { CalendarEvent } from './shapes.ts';

const H = 3_600_000;
const at = (iso: string) => Date.parse(iso);

describe('rrule', () => {
  it('reads and writes the rules both services hold, and refuses the rest in words', () => {
    expect(parseRule('RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10')).toEqual({ freq: 'WEEKLY', interval: 1, count: 10, byDay: [{ day: 'MO' }, { day: 'WE' }] });
    expect(parseRule('freq=monthly;interval=2;byday=-1fr;until=20271231')).toEqual({ freq: 'MONTHLY', interval: 2, until: '20271231', byDay: [{ day: 'FR', n: -1 }] });
    expect(formatRule(parseRule('FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=14'))).toBe('RRULE:FREQ=YEARLY;BYMONTHDAY=14;BYMONTH=3');
    for (const bad of ['FREQ=HOURLY', 'FREQ=DAILY;COUNT=3;UNTIL=20261231', 'FREQ=WEEKLY;BYDAY=2TU', 'FREQ=DAILY;BYSETPOS=1', 'FREQ=DAILY;UNTIL=tomorrow', '']) {
      expect(() => parseRule(bad), bad).toThrow(RuleProblem);
    }
  });

  it('splits a series for this and following: the old ends just before, the new keeps what is left', () => {
    expect(untilBefore('2026-11-12T10:00:00Z')).toBe('20261112T095959Z');
    expect(untilBefore('2026-11-12')).toBe('20261111');
    expect(formatRule(endBefore(parseRule('FREQ=DAILY;COUNT=5'), '20261111'))).toBe('RRULE:FREQ=DAILY;UNTIL=20261111');
    expect(restFrom(parseRule('FREQ=DAILY;COUNT=5'), 3).count).toBe(2);
    expect(restFrom(parseRule('FREQ=DAILY'), 3).count).toBeUndefined();
    expect(untilInstant('20261112T095959Z')).toBe(at('2026-11-12T09:59:59Z'));
  });

  it('turns rules into Graph\'s recurrence and back', () => {
    const zone = 'America/New_York';
    expect(graphRecurrence(parseRule('FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6'), '2026-11-09', zone)).toEqual({
      pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday', 'friday'], firstDayOfWeek: 'sunday' },
      range: { type: 'numbered', startDate: '2026-11-09', numberOfOccurrences: 6, recurrenceTimeZone: zone },
    });
    expect(graphRecurrence(parseRule('FREQ=MONTHLY;BYDAY=2TU;UNTIL=20271231'), '2026-11-10', zone)).toMatchObject({ pattern: { type: 'relativeMonthly', daysOfWeek: ['tuesday'], index: 'second' }, range: { type: 'endDate', endDate: '2027-12-31' } });
    expect(graphRecurrence(parseRule('FREQ=MONTHLY'), '2026-11-15', zone).pattern).toEqual({ type: 'absoluteMonthly', interval: 1, dayOfMonth: 15 });
    expect(graphRecurrence(parseRule('FREQ=YEARLY'), '2026-03-14', zone).pattern).toEqual({ type: 'absoluteYearly', interval: 1, dayOfMonth: 14, month: 3 });
    expect(() => graphRecurrence(parseRule('FREQ=MONTHLY;BYDAY=MO,TU'), '2026-11-09', zone)).toThrow(RuleProblem);
    for (const text of ['FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6', 'FREQ=MONTHLY;INTERVAL=2;BYDAY=-1FR;UNTIL=20271231', 'FREQ=DAILY', 'FREQ=YEARLY;BYMONTHDAY=14;BYMONTH=3']) {
      const rule = parseRule(text);
      expect(ruleOfGraph(graphRecurrence(rule, '2026-11-09', zone)), text).toEqual(rule);
    }
    expect(ruleOfGraph({ pattern: { type: 'hourly' }, range: { type: 'noEnd' } })).toBeUndefined();
  });

  it('puts a UTC UNTIL on the series\' own last local day (Graph\'s endDate), east and west of UTC and across a DST change', () => {
    const daily = (until: string) => parseRule(`FREQ=DAILY;UNTIL=${until}`);
    // Tokyo, 07:00 daily (22:00 UTC the day before): an UNTIL of 16 Dec 07:00 JST keeps the 16th, which the UTC date (15th) lost
    expect(graphRecurrence(daily('20261215T220000Z'), '2026-12-01', 'Asia/Tokyo', '07:00:00').range).toMatchObject({ type: 'endDate', endDate: '2026-12-16' });
    // one second earlier, the 16th's 07:00 is past it: the 15th
    expect(graphRecurrence(daily('20261215T215959Z'), '2026-12-01', 'Asia/Tokyo', '07:00:00').range).toMatchObject({ endDate: '2026-12-15' });
    // New York, 21:00 daily (02:00 UTC the day after): an UNTIL of 15 Dec 21:00 EST ends on the 15th, not the UTC date (16th)
    expect(graphRecurrence(daily('20261216T020000Z'), '2026-12-01', 'America/New_York', '21:00:00').range).toMatchObject({ endDate: '2026-12-15' });
    // across New York's fall-back night: 1 Nov 2026 09:00 EST is 14:00 UTC, so an UNTIL at 13:00 UTC (08:00 EST) is a day early
    expect(graphRecurrence(daily('20261101T140000Z'), '2026-10-20', 'America/New_York', '09:00').range).toMatchObject({ endDate: '2026-11-01' });
    expect(graphRecurrence(daily('20261101T130000Z'), '2026-10-20', 'America/New_York', '09:00').range).toMatchObject({ endDate: '2026-10-31' });
    // a date alone, an all-day series (no time) and no zone keep the date as written
    expect(graphRecurrence(daily('20261215'), '2026-12-01', 'Asia/Tokyo', '07:00:00').range).toMatchObject({ endDate: '2026-12-15' });
    expect(untilDate('20261215T220000Z')).toBe('2026-12-15');
    expect(untilDate('20261215T220000Z', 'Asia/Tokyo')).toBe('2026-12-16');
  });

  it('reads Graph\'s zone names: IANA, and the common Windows ones', () => {
    expect(ianaZone('America/New_York')).toBe('America/New_York');
    expect(ianaZone('Eastern Standard Time')).toBe('America/New_York');
    expect(ianaZone('Tokyo Standard Time')).toBe('Asia/Tokyo');
    expect(ianaZone('Mars Standard Time')).toBeUndefined();
    expect(ianaZone(null)).toBeUndefined();
  });

  it('expands daily, weekly and monthly rules into dates', () => {
    expect([...ruleDates(parseRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=4'), '2026-11-09', '2027-01-01')]).toEqual(['2026-11-09', '2026-11-11', '2026-11-23', '2026-11-25']);
    expect([...ruleDates(parseRule('FREQ=MONTHLY;UNTIL=20270115'), '2026-11-15', '2027-12-31')]).toEqual(['2026-11-15', '2026-12-15', '2027-01-15']);
  });
});

describe('free time', () => {
  const zone = 'America/New_York';
  it('looks only in working hours in the person\'s zone, skipping weekends', () => {
    // Friday 13 to Monday 16 November 2026, New York (UTC-5)
    const windows = workWindows({ start: at('2026-11-13T05:00:00Z'), end: at('2026-11-17T05:00:00Z') }, zone, WORKDAY);
    expect(windows.map((w) => new Date(w.start).toISOString())).toEqual(['2026-11-13T14:00:00.000Z', '2026-11-16T14:00:00.000Z']);
    expect(workWindows({ start: at('2026-11-14T05:00:00Z'), end: at('2026-11-15T05:00:00Z') }, zone, { ...WORKDAY, weekends: true })).toHaveLength(1);
  });

  it('merges busy spans and finds the gaps long enough', () => {
    expect(mergeSpans([{ start: 3, end: 5 }, { start: 1, end: 3 }, { start: 7, end: 8 }])).toEqual([{ start: 1, end: 5 }, { start: 7, end: 8 }]);
    const day = { start: at('2026-11-10T09:00:00Z'), end: at('2026-11-10T17:00:00Z') };
    const busy = [{ start: at('2026-11-10T09:30:00Z'), end: at('2026-11-10T12:00:00Z') }, { start: at('2026-11-10T11:00:00Z'), end: at('2026-11-10T16:30:00Z') }];
    expect(freeSpans([day], busy, 30)).toEqual([{ start: day.start, end: at('2026-11-10T09:30:00Z') }, { start: at('2026-11-10T16:30:00Z'), end: day.end }]);
    expect(freeSpans([day], busy, 45)).toEqual([]);
  });

  it('ranks meeting times by who is free, then earliest', () => {
    const window = { start: at('2026-11-10T09:00:00Z'), end: at('2026-11-10T11:00:00Z') };
    const people = new Map([['you', [{ start: window.start, end: window.start + H }]], ['ada', []]]);
    expect(suggestTimes([window], people, 60, 3).map((s) => [new Date(s.start).toISOString().slice(11, 16), s.busy])).toEqual([['10:00', []], ['09:00', ['you']], ['09:30', ['you']]]);
  });
});

describe('change cards', () => {
  const mine: CalendarEvent = { id: 'e', calendar: 'primary', title: 'Review', start: '2026-11-10T15:00:00Z', end: '2026-11-10T16:00:00Z', allDay: false, organizer: 'me@example.com', myResponse: 'organizer', attendees: [{ email: 'me@example.com', response: 'organizer' }, { email: 'ada@example.com', response: 'accepted' }] };
  const theirs: CalendarEvent = { ...mine, organizer: 'sam@example.com', myResponse: 'accepted', attendees: [{ email: 'sam@example.com', response: 'organizer' }, { email: 'me@example.com', response: 'accepted' }] };
  const service = { name: 'Outlook', canStayQuiet: false };

  it('says who each change tells', () => {
    expect(toldBy('delete_event', {}, mine)).toEqual(['ada@example.com']);
    expect(toldBy('delete_event', { notify: false }, mine)).toEqual([]);
    expect(toldBy('delete_event', {}, theirs)).toEqual([]);
    expect(toldBy('add_attendees', { attendees: ['zed@example.com', 'ADA@example.com'] }, mine)).toEqual(['ada@example.com', 'zed@example.com']);
    expect(toldBy('respond_event', { response: 'accept' }, theirs)).toEqual(['sam@example.com']);
    expect(toldBy('create_event', { attendees: ['a@x.com', 'A@x.com'] }, undefined)).toEqual(['a@x.com']);
  });

  it('refuses what can\'t be done: quiet where the service always tells, others\' guests, answering one\'s own', () => {
    expect(changeProblem('delete_event', { notify: false }, mine, service)).toContain('always tells the guests');
    expect(changeProblem('delete_event', { notify: false }, mine, { ...service, canStayQuiet: true })).toBeUndefined();
    expect(changeProblem('delete_event', { notify: false }, { ...mine, attendees: [] }, service)).toBeUndefined();
    expect(changeProblem('cancel_event', {}, theirs, service)).toContain('Only the organizer (sam@example.com)');
    expect(changeProblem('respond_event', { response: 'accept' }, mine, service)).toContain('own meeting');
  });

  it('words a card: the change, the event, which occurrences, who will be told', () => {
    const card = cardFor('delete_event', { scope: 'series' }, { ...mine, seriesId: 's' }, 'UTC', service);
    expect(card).toEqual({ title: 'Delete "Review"', irreversible: true, parts: [{ type: 'text', text: '**Delete** "Review" (Tue, 10 Nov 2026, 15:00–16:00): every occurrence of the series.\n\n**Who will be told:** ada@example.com (Outlook sends each a cancellation).' }] });
    expect(whenText({ start: '2026-12-02', end: '2026-12-03', allDay: true }, 'Asia/Tokyo')).toBe('Wed, 2 Dec 2026, all day');
  });
});

describe('retrying', () => {
  it('waits as asked, backs off without a Retry-After, and gives up past the limit', async () => {
    const statuses = [429, 500, 200];
    const waits: number[] = [];
    const answer = await sendRetrying(() => Promise.resolve(new Response('ok', { status: statuses.shift() ?? 200, headers: statuses.length === 2 ? { 'retry-after': '2' } : {} })), {
      policy: { retries: 2, maxWait: 5_000 }, sleep: (ms) => { waits.push(ms); return Promise.resolve(); }, now: () => 0,
      busy: (status) => status === 429 || status >= 500, gaveUp: () => new Error('busy'),
    });
    expect(answer.text).toBe('ok');
    expect(waits).toEqual([2_000, 2_000]);
    await expect(sendRetrying(() => Promise.resolve(new Response('', { status: 503 })), {
      policy: { retries: 1, maxWait: 5_000 }, sleep: () => Promise.resolve(), now: () => 0, busy: () => true, gaveUp: (status) => new Error(`gave up on ${status}`),
    })).rejects.toThrow('gave up on 503');
  });
});
