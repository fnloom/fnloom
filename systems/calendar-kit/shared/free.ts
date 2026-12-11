/**
 * Free time, worked out the same way for both calendar systems: busy spans merged, the working hours of each day in the
 * person's zone, and the gaps long enough for what they want to fit; for several people, meeting times ranked by who
 * is free (everyone first), earliest first.
 */
import { addDays, instantOfWall, wallAt } from './zones.ts';

/** A span of time, as instants (ms). */
export interface Span {
  readonly start: number;
  readonly end: number;
}

/** The working day free time is looked for in: wall clocks in the person's zone, and whether weekends count. */
export interface Workday {
  /** `09:00`. */
  readonly start: string;
  /** `17:00`. */
  readonly end: string;
  readonly weekends: boolean;
}

/** The working day when the person names none. */
export const WORKDAY: Workday = { start: '09:00', end: '17:00', weekends: false };

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Whether text is a wall clock (`09:00`, `17:30`). */
export function isClock(text: string): boolean {
  return CLOCK.test(text);
}

/** Busy spans sorted and merged where they touch or overlap. */
export function mergeSpans(spans: readonly Span[]): Span[] {
  const sorted = spans.filter((span) => span.end > span.start).toSorted((a, b) => a.start - b.start);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && span.start <= last.end) { merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, span.end) }; } else { merged.push(span); }
  }
  return merged;
}

/** The working hours of each day the range touches, cut to the range: the windows free time is looked for in. */
export function workWindows(range: Span, zone: string, workday: Workday): Span[] {
  const windows: Span[] = [];
  const firstDay = wallAt(range.start, zone).slice(0, 10);
  const lastDay = wallAt(range.end, zone).slice(0, 10);
  for (let day = firstDay; day <= lastDay; day = addDays(day, 1)) {
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    if (!workday.weekends && (weekday === 0 || weekday === 6)) { continue; }
    const start = instantOfWall(`${day}T${workday.start}:00`, zone);
    const end = instantOfWall(`${day}T${workday.end}:00`, zone);
    if (start === undefined || end === undefined || end <= start) { continue; }
    const cut = { start: Math.max(start, range.start), end: Math.min(end, range.end) };
    if (cut.end > cut.start) { windows.push(cut); }
  }
  return windows;
}

/** The gaps between busy spans inside the windows that are at least `minutes` long, earliest first. */
export function freeSpans(windows: readonly Span[], busy: readonly Span[], minutes: number): Span[] {
  const merged = mergeSpans(busy);
  const free: Span[] = [];
  for (const window of windows) {
    let at = window.start;
    for (const span of merged) {
      if (span.end <= at || span.start >= window.end) { continue; }
      if (span.start > at) { free.push({ start: at, end: span.start }); }
      at = Math.max(at, span.end);
      if (at >= window.end) { break; }
    }
    if (at < window.end) { free.push({ start: at, end: window.end }); }
  }
  return free.filter((span) => span.end - span.start >= minutes * 60_000);
}

/** One meeting time: when, and who is free or busy then. */
export interface Suggestion {
  readonly start: number;
  readonly end: number;
  readonly free: string[];
  readonly busy: string[];
}

/**
 * Meeting times of `minutes` for several people (each with their busy spans), on a `step`-minute grid inside the
 * windows: times when everyone is free first, then those with fewest busy, earliest first within each.
 */
export function suggestTimes(windows: readonly Span[], people: ReadonlyMap<string, readonly Span[]>, minutes: number, limit: number, step = 30): Suggestion[] {
  const length = minutes * 60_000;
  const merged = new Map([...people].map(([who, spans]) => [who, mergeSpans(spans)]));
  const candidates: Suggestion[] = [];
  for (const window of windows) {
    // starts on the grid (whole half hours by default), in the window, long enough to fit
    const grid = step * 60_000;
    for (let start = Math.ceil(window.start / grid) * grid; start + length <= window.end; start += grid) {
      const end = start + length;
      const free: string[] = [];
      const busy: string[] = [];
      for (const [who, spans] of merged) {
        (spans.some((span) => span.start < end && span.end > start) ? busy : free).push(who);
      }
      candidates.push({ start, end, free, busy });
    }
  }
  return candidates.toSorted((a, b) => a.busy.length - b.busy.length || a.start - b.start).slice(0, limit);
}
