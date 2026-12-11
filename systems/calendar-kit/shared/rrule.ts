/**
 * Repeating events, as both calendar systems take and give them: an RFC 5545 `RRULE` (what Google stores, and what the
 * fns speak), read into a `Rule`, written back, turned into Microsoft Graph's `patternedRecurrence` and back, and
 * split for "this and following" (the old series ends the day before, a new one starts there). Only what both
 * services can hold is taken: FREQ (daily, weekly, monthly, yearly), INTERVAL, COUNT, UNTIL, BYDAY (with an ordinal for
 * "the second Tuesday", "the last Friday"), BYMONTHDAY and BYMONTH.
 */
import { addDays, knownZone, wallAt } from './zones.ts';

/** The days, as RRULE spells them, Sunday first (`Date.getUTCDay()` order). */
export const RULE_DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
export type RuleDay = typeof RULE_DAYS[number];
/** The same days, as Graph spells them. */
export const GRAPH_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
export type GraphDay = typeof GRAPH_DAYS[number];
/** Graph's week index for "the nth weekday of the month": RRULE's 1 to 4, and -1 for the last. */
const GRAPH_INDEX = { 1: 'first', 2: 'second', 3: 'third', 4: 'fourth', [-1]: 'last' } as const;
type GraphIndex = typeof GRAPH_INDEX[keyof typeof GRAPH_INDEX];

/** A repeat rule, read from RRULE text. */
export interface Rule {
  readonly freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  readonly interval: number;
  /** Ends after this many occurrences. */
  readonly count?: number;
  /** Ends on this day or instant, as RRULE writes it (`20261231` or `20261231T235959Z`). */
  readonly until?: string;
  /** Weekdays; with `n` ("2TU": the second Tuesday, "-1FR": the last Friday) in a monthly or yearly rule. */
  readonly byDay?: ReadonlyArray<{ readonly day: RuleDay; readonly n?: number }>;
  readonly byMonthDay?: number;
  readonly byMonth?: number;
}

/** What a rule's text gets wrong, in words a person or model can fix. */
export class RuleProblem extends Error {
  override readonly name = 'RuleProblem';
}

const UNTIL = /^\d{8}(T\d{6}Z?)?$/;

/**
 * Read RRULE text (`RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10`, with or without `RRULE:`). Throws `RuleProblem` for text
 * that is not a rule both services can hold.
 */
export function parseRule(text: string): Rule {
  const body = text.trim().replace(/^RRULE:/i, '');
  if (body === '' || body.includes('\n')) { throw new RuleProblem('Give one RRULE, such as RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10.'); }
  const parts = new Map<string, string>();
  for (const part of body.split(';')) {
    const [key, value] = part.split('=', 2);
    if (key === undefined || value === undefined || key === '' || value === '') { throw new RuleProblem(`"${part}" isn't a NAME=VALUE part of an RRULE.`); }
    parts.set(key.toUpperCase(), value.toUpperCase());
  }
  const freq = parts.get('FREQ');
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') { throw new RuleProblem('FREQ must be DAILY, WEEKLY, MONTHLY or YEARLY.'); }
  const known = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'WKST']);
  const unknown = [...parts.keys()].filter((key) => !known.has(key));
  if (unknown.length > 0) { throw new RuleProblem(`${unknown.join(', ')} can't be used: a rule may say FREQ, INTERVAL, COUNT or UNTIL, BYDAY, BYMONTHDAY and BYMONTH.`); }
  const whole = (key: string, min: number, max: number): number | undefined => {
    const value = parts.get(key);
    if (value === undefined) { return undefined; }
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) { throw new RuleProblem(`${key} must be a whole number from ${min} to ${max}.`); }
    return n;
  };
  const interval = whole('INTERVAL', 1, 999) ?? 1;
  const count = whole('COUNT', 1, 999);
  const until = parts.get('UNTIL');
  if (until !== undefined && !UNTIL.test(until)) { throw new RuleProblem('UNTIL must be a date (20261231) or a UTC time (20261231T235959Z).'); }
  if (count !== undefined && until !== undefined) { throw new RuleProblem('Give COUNT or UNTIL, not both.'); }
  const byDay = parts.get('BYDAY')?.split(',').map((item) => {
    const match = /^([+-]?\d)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(item);
    if (match === null) { throw new RuleProblem(`BYDAY "${item}" isn't a day (MO) or an nth day (2TU, -1FR).`); }
    const n = match[1] === undefined ? undefined : Number(match[1]);
    if (n !== undefined && ![1, 2, 3, 4, -1].includes(n)) { throw new RuleProblem('An nth day in BYDAY is 1 to 4, or -1 for the last.'); }
    return { day: match[2] as RuleDay, ...(n === undefined ? {} : { n }) }; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- the pattern only matches the seven days
  });
  if (byDay !== undefined && byDay.some((d) => d.n !== undefined) && (freq === 'DAILY' || freq === 'WEEKLY')) { throw new RuleProblem('An nth day (2TU) goes with FREQ=MONTHLY or YEARLY.'); }
  if (byDay !== undefined && byDay.some((d) => d.n !== undefined) && byDay.length > 1) { throw new RuleProblem('Give one nth day (2TU), not several.'); }
  const byMonthDay = whole('BYMONTHDAY', 1, 31);
  const byMonth = whole('BYMONTH', 1, 12);
  return {
    freq, interval,
    ...(count === undefined ? {} : { count }),
    ...(until === undefined ? {} : { until }),
    ...(byDay === undefined ? {} : { byDay }),
    ...(byMonthDay === undefined ? {} : { byMonthDay }),
    ...(byMonth === undefined ? {} : { byMonth }),
  };
}

/** A rule as RRULE text (`RRULE:FREQ=…`). */
export function formatRule(rule: Rule): string {
  const parts = [`FREQ=${rule.freq}`];
  if (rule.interval !== 1) { parts.push(`INTERVAL=${rule.interval}`); }
  if (rule.byDay !== undefined) { parts.push(`BYDAY=${rule.byDay.map((d) => `${d.n ?? ''}${d.day}`).join(',')}`); }
  if (rule.byMonthDay !== undefined) { parts.push(`BYMONTHDAY=${rule.byMonthDay}`); }
  if (rule.byMonth !== undefined) { parts.push(`BYMONTH=${rule.byMonth}`); }
  if (rule.count !== undefined) { parts.push(`COUNT=${rule.count}`); }
  if (rule.until !== undefined) { parts.push(`UNTIL=${rule.until}`); }
  return `RRULE:${parts.join(';')}`;
}

/** The RRULE among a Google event's `recurrence` lines (which may also hold EXDATE and RDATE lines). */
export function ruleLine(lines: readonly string[] | undefined): string | undefined {
  return lines?.find((line) => /^RRULE:/i.test(line));
}

/** The weekday of a date (`2026-11-09` is MO). */
export function dayOf(date: string): RuleDay {
  return RULE_DAYS[new Date(`${date}T00:00:00Z`).getUTCDay()] ?? 'SU';
}

/** The last instant an `UNTIL` allows: a UTC time as written, a date's whole day (UTC). */
export function untilInstant(until: string): number {
  const date = untilDate(until);
  if (until.length === 8) { return Date.parse(`${date}T23:59:59Z`); }
  return Date.parse(`${date}T${until.slice(9, 11)}:${until.slice(11, 13)}:${until.slice(13, 15)}Z`);
}

/**
 * The date an `UNTIL` names. A date alone, or with no zone, is its date part as written. A UTC time in a series' `zone`
 * is the last local day it reaches: its day there, or the day before when the series' occurrences start (`startTime`,
 * `HH:MM:SS` on the wall clock) later in the day than the `UNTIL` does there. East of UTC the day as written can be a
 * day early (losing the last occurrence), west of it a day late (adding one).
 */
export function untilDate(until: string, zone?: string, startTime?: string): string {
  const written = `${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6, 8)}`;
  if (until.length === 8 || zone === undefined || !knownZone(zone)) { return written; }
  const wall = wallAt(untilInstant(until), zone);
  const day = wall.slice(0, 10);
  return startTime !== undefined && startTime.padEnd(8, ':00').slice(0, 8) > wall.slice(11, 19) ? addDays(day, -1) : day;
}

/**
 * The UNTIL of a series that stops just before an occurrence starting at `start` ("this and following" splits a series
 * in two): for an all-day occurrence (a date) the day before, else one second before it, in UTC.
 */
export function untilBefore(start: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) { return addDays(start, -1).replace(/-/g, ''); }
  return new Date(Date.parse(start) - 1_000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/** The rule of the old series once split: it ends at `until`, and keeps no count. */
export function endBefore(rule: Rule, until: string): Rule {
  const { count: _count, until: _until, ...rest } = rule;
  return { ...rest, until };
}

/** The rule of the new series that starts at an occurrence, `done` occurrences into the old one: a count goes down by them. */
export function restFrom(rule: Rule, done: number): Rule {
  if (rule.count === undefined) { return rule; }
  return { ...rule, count: Math.max(1, rule.count - done) };
}

// ─── Graph's patternedRecurrence ──────────────────────────────────────────────

/** Graph's recurrence pattern (the fields this kit reads and writes). */
export interface GraphPattern {
  type: 'daily' | 'weekly' | 'absoluteMonthly' | 'relativeMonthly' | 'absoluteYearly' | 'relativeYearly';
  interval: number;
  daysOfWeek?: GraphDay[];
  dayOfMonth?: number;
  month?: number;
  index?: GraphIndex;
  firstDayOfWeek?: GraphDay;
}

/** Graph's recurrence range. */
export interface GraphRange {
  type: 'endDate' | 'noEnd' | 'numbered';
  startDate: string;
  endDate?: string;
  numberOfOccurrences?: number;
  recurrenceTimeZone?: string;
}

/** Graph's `patternedRecurrence`. */
export interface GraphRecurrence {
  pattern: GraphPattern;
  range: GraphRange;
}

const graphDay = (day: RuleDay): GraphDay => GRAPH_DAYS[RULE_DAYS.indexOf(day)] ?? 'sunday';
const ruleDay = (day: string): RuleDay => RULE_DAYS[GRAPH_DAYS.findIndex((name) => name === day.toLowerCase())] ?? 'SU';

/**
 * A rule as Graph's recurrence, for a series whose first occurrence is on `startDate` (in `zone`), at `startTime`
 * (`HH:MM:SS` there; absent for an all-day series), which places a UTC `UNTIL` on the right local day. Throws
 * `RuleProblem` for a rule Graph can't hold (several days in a monthly rule).
 */
export function graphRecurrence(rule: Rule, startDate: string, zone: string, startTime?: string): GraphRecurrence {
  const nth = rule.byDay?.find((d) => d.n !== undefined);
  const day = Number(startDate.slice(8, 10));
  const month = Number(startDate.slice(5, 7));
  let pattern: GraphPattern;
  switch (rule.freq) {
    case 'DAILY':
      pattern = { type: 'daily', interval: rule.interval };
      break;
    case 'WEEKLY':
      pattern = { type: 'weekly', interval: rule.interval, daysOfWeek: (rule.byDay ?? [{ day: dayOf(startDate) }]).map((d) => graphDay(d.day)), firstDayOfWeek: 'sunday' };
      break;
    case 'MONTHLY':
      if ((rule.byDay?.length ?? 0) > 0 && nth === undefined) { throw new RuleProblem('Outlook repeats monthly on one day of the month (BYMONTHDAY=15) or one nth weekday (BYDAY=2TU).'); }
      pattern = nth === undefined
        ? { type: 'absoluteMonthly', interval: rule.interval, dayOfMonth: rule.byMonthDay ?? day }
        : { type: 'relativeMonthly', interval: rule.interval, daysOfWeek: [graphDay(nth.day)], index: GRAPH_INDEX[nth.n === -1 ? -1 : (nth.n as 1 | 2 | 3 | 4)] }; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- parseRule allows only 1 to 4 and -1
      break;
    case 'YEARLY':
      if ((rule.byDay?.length ?? 0) > 0 && nth === undefined) { throw new RuleProblem('Outlook repeats yearly on one date or one nth weekday of a month.'); }
      pattern = nth === undefined
        ? { type: 'absoluteYearly', interval: rule.interval, dayOfMonth: rule.byMonthDay ?? day, month: rule.byMonth ?? month }
        : { type: 'relativeYearly', interval: rule.interval, daysOfWeek: [graphDay(nth.day)], index: GRAPH_INDEX[nth.n === -1 ? -1 : (nth.n as 1 | 2 | 3 | 4)], month: rule.byMonth ?? month }; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- as above
      break;
  }
  const range: GraphRange = rule.count !== undefined
    ? { type: 'numbered', startDate, numberOfOccurrences: rule.count, recurrenceTimeZone: zone }
    : rule.until !== undefined
      ? { type: 'endDate', startDate, endDate: untilDate(rule.until, zone, startTime), recurrenceTimeZone: zone }
      : { type: 'noEnd', startDate, recurrenceTimeZone: zone };
  return { pattern, range };
}

/** Graph's recurrence as it is read back (any field may be missing or null). */
export interface GraphRecurrenceRead {
  readonly pattern?: { readonly type?: string | undefined; readonly interval?: number | null | undefined; readonly daysOfWeek?: readonly string[] | null | undefined; readonly dayOfMonth?: number | null | undefined; readonly month?: number | null | undefined; readonly index?: string | null | undefined } | null | undefined;
  readonly range?: { readonly type?: string | undefined; readonly endDate?: string | null | undefined; readonly numberOfOccurrences?: number | null | undefined } | null | undefined;
}

/** Graph's recurrence as a rule (for an event's `recurrence`); undefined for a pattern it doesn't know. */
export function ruleOfGraph(recurrence: GraphRecurrenceRead | null | undefined): Rule | undefined {
  const pattern = recurrence?.pattern;
  const range = recurrence?.range;
  if (pattern === null || pattern === undefined || range === null || range === undefined) { return undefined; }
  const interval = pattern.interval ?? 1;
  const days = (pattern.daysOfWeek ?? []).map((day) => ({ day: ruleDay(day) }));
  const index = Object.entries(GRAPH_INDEX).find(([, name]) => name === pattern.index)?.[0];
  const nth = index === undefined || days[0] === undefined ? undefined : [{ day: days[0].day, n: Number(index) }];
  const end = range.type === 'numbered' && typeof range.numberOfOccurrences === 'number' ? { count: range.numberOfOccurrences }
    : range.type === 'endDate' && typeof range.endDate === 'string' ? { until: range.endDate.replace(/-/g, '') } : {};
  const dayOfMonth = typeof pattern.dayOfMonth === 'number' ? { byMonthDay: pattern.dayOfMonth } : {};
  const month = typeof pattern.month === 'number' ? { byMonth: pattern.month } : {};
  switch (pattern.type ?? '') {
    case 'daily': return { freq: 'DAILY', interval, ...end };
    case 'weekly': return { freq: 'WEEKLY', interval, ...(days.length > 0 ? { byDay: days } : {}), ...end };
    case 'absoluteMonthly': return { freq: 'MONTHLY', interval, ...dayOfMonth, ...end };
    case 'relativeMonthly': return nth === undefined ? undefined : { freq: 'MONTHLY', interval, byDay: nth, ...end };
    case 'absoluteYearly': return { freq: 'YEARLY', interval, ...dayOfMonth, ...month, ...end };
    case 'relativeYearly': return nth === undefined ? undefined : { freq: 'YEARLY', interval, byDay: nth, ...month, ...end };
    default: return undefined;
  }
}

// ─── expanding (for fakes, and to count occurrences) ──────────────────────────

/**
 * The dates a rule happens on, from the series' first date, up to and including `last` (and its own end). Daily and
 * weekly rules, and monthly ones on a day of the month; used by the test fakes to expand series as the services do.
 */
export function* ruleDates(rule: Rule, first: string, last: string): Generator<string> {
  const end = rule.until === undefined ? last : untilDate(rule.until) < last ? untilDate(rule.until) : last;
  const weekStart = (date: string): string => addDays(date, -RULE_DAYS.indexOf(dayOf(date)));
  const between = (a: string, b: string): number => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
  const days = (rule.byDay ?? [{ day: dayOf(first) }]).map((d) => d.day);
  let count = 0;
  for (let date = first; date <= end; date = addDays(date, 1)) {
    let on: boolean;
    if (rule.freq === 'DAILY') { on = between(first, date) % rule.interval === 0; }
    else if (rule.freq === 'WEEKLY') { on = days.includes(dayOf(date)) && (between(weekStart(first), weekStart(date)) / 7) % rule.interval === 0; }
    else if (rule.freq === 'MONTHLY') {
      const months = (Number(date.slice(0, 4)) - Number(first.slice(0, 4))) * 12 + Number(date.slice(5, 7)) - Number(first.slice(5, 7));
      on = Number(date.slice(8, 10)) === (rule.byMonthDay ?? Number(first.slice(8, 10))) && months % rule.interval === 0;
    } else { on = date.slice(5) === first.slice(5) && (Number(date.slice(0, 4)) - Number(first.slice(0, 4))) % rule.interval === 0; }
    if (!on) { continue; }
    count += 1;
    if (rule.count !== undefined && count > rule.count) { return; }
    yield date;
  }
}
