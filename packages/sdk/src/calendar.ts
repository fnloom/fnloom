/**
 * A calendar source's fn shape (`core/calendar.ts`): what a read fn declares so the hub's calendar (the Schedule page)
 * asks it for its entries in a range. Spread it into `fn({ ... })` with the fn's own description:
 *
 * ```ts
 * calendar: fn({ description: 'Tasks by their scheduled time, else their due date.', ...calendarSource }),
 * ```
 *
 * Its args are the range (`from`, `to`: ms since the epoch); it returns `{ entries }` (`CalendarEntry`: an id, a title,
 * a start, and optionally an end, all day, due, a colour, a category, a line of detail and a link to the item). It must
 * be a read (`effects.mode: 'read'`, set here): it changes nothing, as the calendar asks it whenever the page shows.
 */
import { CALENDAR_TAG, CalendarRange, CalendarSourceResult } from '@fnloom/core';
import { ginAs } from './zod-gin.ts';

/** A calendar source's args, result, tag and read mode, to spread into `fn({ ... })`. */
export const calendarSource = {
  args: ginAs(CalendarRange),
  returns: ginAs(CalendarSourceResult),
  tags: [CALENDAR_TAG],
  effects: { mode: 'read' as const, free: true },
};
