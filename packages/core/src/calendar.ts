/**
 * Calendar sources: any system can put its dated things (tasks due, synced events, bookings) on the hub's calendar, the
 * Schedule page (`/s/schedule/calendar`), beside the schedules' runs. A source is a read fn tagged `calendar`
 * (`CALENDAR_TAG`) whose args take a range (`CalendarRange`: `from` and `to`, instants) and which returns the entries
 * in it (`CalendarSourceResult`). The hub's `calendarEntries` asks every source the person may use, as that person (a
 * quiet read, as a widget's), and gives the calendar their entries together, each with its source, so the page shows
 * them with a filter per source. A source that fails or answers something else is named in `problems`; the others
 * still show.
 *
 * An entry is a span (`start`, `end`), a point (`start` alone), or a due point (`due`: drawn as a deadline), all day
 * or at a time, with a colour, a category, a line of detail and a link back to the item (a page of its system, or a
 * run).
 */
import { z } from 'zod';
import { QualifiedName, RunId, SystemName, Timestamp } from './primitives.ts';

/** The tag that makes a read fn a calendar source. */
export const CALENDAR_TAG = 'calendar';

/** The most entries one source gives for one range; past it the source should narrow what it returns. */
export const CALENDAR_ENTRIES_MAX = 1000;

/** The longest range the calendar asks for at once (a month view's six weeks, with room). */
export const CALENDAR_RANGE_MAX_MS = 100 * 24 * 60 * 60 * 1000;

/** A calendar source's args: the instants the calendar shows, `from` (inclusive) to `to` (exclusive). */
export const CalendarRange = z.object({
  from: Timestamp.describe('The start of the range, ms since the epoch (inclusive).'),
  to: Timestamp.describe('The end of the range, ms since the epoch (exclusive).'),
});
export type CalendarRange = z.infer<typeof CalendarRange>;

/**
 * Where an entry leads: a page of a system (its own item page, `/s/<system>/<page>/<path…>?<query>`), or a run's page.
 */
export const CalendarLink = z.union([
  z.object({
    page: z.object({
      system: SystemName,
      page: z.string().min(1).max(100),
      path: z.array(z.string().min(1).max(200)).max(10).optional(),
      query: z.record(z.string(), z.string().max(500)).optional(),
    }),
  }),
  z.object({ run: RunId }),
]);
export type CalendarLink = z.infer<typeof CalendarLink>;

/**
 * One entry a source puts on the calendar. `id` is unique within its source (a task's record id). `start` is when it
 * starts, or the point it marks; `end`, when given, when it ends (after `start`). `allDay` shows it on the viewer's
 * day of `start` with no time; `due` marks a deadline. `colour` (`#rrggbb`) tints it, else its source's colour does;
 * `category` is a word shown with it (a task's category or state); `detail` a line about it; `link` where it leads.
 */
export const CalendarEntry = z.object({
  id: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
  start: Timestamp,
  end: Timestamp.optional(),
  allDay: z.boolean().optional(),
  due: z.boolean().optional(),
  colour: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  category: z.string().min(1).max(60).optional(),
  detail: z.string().max(500).optional(),
  link: CalendarLink.optional(),
});
export type CalendarEntry = z.infer<typeof CalendarEntry>;

/** What a calendar source returns: its entries in the range (each starting, or ending, inside it). */
export const CalendarSourceResult = z.object({ entries: z.array(CalendarEntry).max(CALENDAR_ENTRIES_MAX) });
export type CalendarSourceResult = z.infer<typeof CalendarSourceResult>;

/** A calendar source as the calendar lists it, for its filter: the fn, its system, and its words. */
export const CalendarSourceView = z.object({
  fn: QualifiedName,
  system: SystemName,
  label: z.string(),
  description: z.string(),
});
export type CalendarSourceView = z.infer<typeof CalendarSourceView>;

/** `calendarEntries`: a range, and the sources to ask (every one the person may use when left out). */
export const CalendarEntriesQuery = CalendarRange.extend({ sources: z.array(QualifiedName).max(50).optional() });
export type CalendarEntriesQuery = z.infer<typeof CalendarEntriesQuery>;

/** An entry with the source that gave it. */
export const SourcedCalendarEntry = CalendarEntry.extend({ source: QualifiedName });
export type SourcedCalendarEntry = z.infer<typeof SourcedCalendarEntry>;

/** A source that could not answer, and why, in words. */
export const CalendarSourceProblem = z.object({ source: QualifiedName, message: z.string() });
export type CalendarSourceProblem = z.infer<typeof CalendarSourceProblem>;

/**
 * `calendarEntries`'s answer: every source the person may use (for the filter, asked or not), the entries of those
 * asked, in start order, and the sources that failed.
 */
export const CalendarEntries = z.object({
  sources: z.array(CalendarSourceView),
  entries: z.array(SourcedCalendarEntry),
  problems: z.array(CalendarSourceProblem),
});
export type CalendarEntries = z.infer<typeof CalendarEntries>;
