/**
 * How the signed-in person reads dates and times, for every place the app formats one: the zone, clock (12- or
 * 24-hour) and first day of the week they set in Settings › Account › Time zone, else this browser's own. The app sets
 * it from the person's profile (`setPersonFormats`) as they sign in and whenever it changes; formatting reads it
 * (`dateOptions`, `calendarDay`, `daysBetween`, `weekStart`). Pure apart from that one setting, so it is tested alone.
 */

/** What a person set, as their profile carries it. */
export interface PersonFormats {
  /** IANA; absent: this browser's zone. */
  readonly timeZone?: string | undefined;
  readonly hourCycle?: 'h12' | 'h23' | undefined;
  /** ISO: 1 Monday … 7 Sunday; absent: the language's. */
  readonly weekStart?: number | undefined;
}

let current: PersonFormats = {};

/** Whether the platform knows a zone. */
function knownZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Take the person's formats from their profile: only what they set by hand (`placeSource: manual`) overrides this
 * browser's; following the browser, the browser's own zone and clock are already theirs.
 */
export function setPersonFormats(user: { readonly timeZone?: string | undefined; readonly hourCycle?: 'h12' | 'h23' | undefined; readonly weekStart?: number | undefined; readonly placeSource?: 'device' | 'manual' | undefined } | undefined): void {
  if (user?.placeSource !== 'manual') { current = {}; return; }
  current = {
    ...(user.timeZone !== undefined && knownZone(user.timeZone) ? { timeZone: user.timeZone } : {}),
    ...(user.hourCycle === undefined ? {} : { hourCycle: user.hourCycle }),
    ...(user.weekStart === undefined ? {} : { weekStart: user.weekStart }),
  };
}

/** The formats in use. */
export function personFormats(): PersonFormats {
  return current;
}

/**
 * `Intl.DateTimeFormat` options with the person's zone and clock added (their own, when set; else the browser's).
 * A clock only matters to options that show the hour.
 */
export function dateOptions(options: Intl.DateTimeFormatOptions = {}): Intl.DateTimeFormatOptions {
  const shows = options.hour !== undefined || options.timeStyle !== undefined;
  return {
    ...options,
    ...(current.timeZone === undefined || options.timeZone !== undefined ? {} : { timeZone: current.timeZone }),
    ...(current.hourCycle === undefined || !shows ? {} : { hourCycle: current.hourCycle }),
  };
}

/** The calendar day an instant falls on for the person (`2026-11-07`), in their zone (`timeZone` overrides it). */
export function calendarDay(at: number, timeZone = current.timeZone): string {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', ...(timeZone === undefined ? {} : { timeZone }) }).format(new Date(at));
}

/** Whole calendar days from `from` to `to` for the person (1 for any time yesterday, whatever the hour). */
export function daysBetween(from: number, to: number, timeZone = current.timeZone): number {
  const day = (at: number): number => Date.parse(`${calendarDay(at, timeZone)}T00:00:00Z`);
  return Math.round((day(to) - day(from)) / 86_400_000);
}

/** The person's first day of the week (1 Monday … 7 Sunday): theirs, else the language's, else Monday. */
export function weekStart(locale?: string): number {
  if (current.weekStart !== undefined) { return current.weekStart; }
  try {
    // `getWeekInfo()` in newer browsers, the `weekInfo` getter in older ones; neither in some
    const info: object = new Intl.Locale(locale ?? (typeof navigator === 'undefined' ? 'en-US' : navigator.language));
    const week: unknown = 'getWeekInfo' in info && typeof info.getWeekInfo === 'function' ? info.getWeekInfo.call(info) : 'weekInfo' in info ? info.weekInfo : undefined;
    const firstDay = typeof week === 'object' && week !== null && 'firstDay' in week ? week.firstDay : undefined;
    return typeof firstDay === 'number' && firstDay >= 1 && firstDay <= 7 ? firstDay : 1;
  } catch {
    return 1;
  }
}
