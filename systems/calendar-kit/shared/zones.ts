/**
 * Wall-clock times and time zones, shared by both calendar systems. Microsoft Graph gives and takes an event's times as
 * a wall clock (`2026-11-09T09:00:00`) plus the IANA or Windows zone it is in, never with an offset; the fns speak ISO
 * times with offsets; working hours and free time are wall clocks in the person's zone. These helpers turn one into the
 * other with the runtime's own zone data (`Intl`), so daylight saving changes come out right.
 */

/** A wall clock: date, hours and minutes, optional seconds and a fraction of any length (Graph sends seven digits). */
const WALL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
/** A date alone. */
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A date-time that says its offset (`Z` or `±hh:mm`). */
export const HAS_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let found = formatters.get(zone);
  if (found === undefined) {
    found = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formatters.set(zone, found);
  }
  return found;
}

/** Whether the runtime knows a zone's name. */
export function knownZone(zone: string): boolean {
  try {
    formatter(zone);
    return true;
  } catch {
    return false;
  }
}

/**
 * Windows zone names as Graph may give them (a series' `recurrenceTimeZone`, an event's `originalStartTimeZone`), with
 * the IANA zone each stands for (CLDR's main mapping), for the common ones.
 */
const WINDOWS_ZONES: Readonly<Record<string, string>> = {
  'Dateline Standard Time': 'Etc/GMT+12', 'UTC-11': 'Etc/GMT+11', 'Hawaiian Standard Time': 'Pacific/Honolulu', 'Alaskan Standard Time': 'America/Anchorage',
  'Pacific Standard Time': 'America/Los_Angeles', 'US Mountain Standard Time': 'America/Phoenix', 'Mountain Standard Time': 'America/Denver',
  'Central Standard Time': 'America/Chicago', 'Central America Standard Time': 'America/Guatemala', 'Canada Central Standard Time': 'America/Regina',
  'Central Standard Time (Mexico)': 'America/Mexico_City', 'Eastern Standard Time': 'America/New_York', 'US Eastern Standard Time': 'America/Indianapolis',
  'SA Pacific Standard Time': 'America/Bogota', 'Atlantic Standard Time': 'America/Halifax', 'Venezuela Standard Time': 'America/Caracas',
  'Newfoundland Standard Time': 'America/St_Johns', 'E. South America Standard Time': 'America/Sao_Paulo', 'Argentina Standard Time': 'America/Buenos_Aires',
  'Pacific SA Standard Time': 'America/Santiago', 'UTC': 'UTC', 'Coordinated Universal Time': 'UTC', 'GMT Standard Time': 'Europe/London',
  'Greenwich Standard Time': 'Atlantic/Reykjavik', 'W. Europe Standard Time': 'Europe/Berlin', 'Central Europe Standard Time': 'Europe/Budapest',
  'Romance Standard Time': 'Europe/Paris', 'Central European Standard Time': 'Europe/Warsaw', 'W. Central Africa Standard Time': 'Africa/Lagos',
  'GTB Standard Time': 'Europe/Bucharest', 'E. Europe Standard Time': 'Europe/Chisinau', 'FLE Standard Time': 'Europe/Kiev', 'Israel Standard Time': 'Asia/Jerusalem',
  'Egypt Standard Time': 'Africa/Cairo', 'South Africa Standard Time': 'Africa/Johannesburg', 'Turkey Standard Time': 'Europe/Istanbul',
  'Arab Standard Time': 'Asia/Riyadh', 'Russian Standard Time': 'Europe/Moscow', 'E. Africa Standard Time': 'Africa/Nairobi', 'Iran Standard Time': 'Asia/Tehran',
  'Arabian Standard Time': 'Asia/Dubai', 'Afghanistan Standard Time': 'Asia/Kabul', 'Pakistan Standard Time': 'Asia/Karachi', 'India Standard Time': 'Asia/Calcutta',
  'Nepal Standard Time': 'Asia/Katmandu', 'Bangladesh Standard Time': 'Asia/Dhaka', 'SE Asia Standard Time': 'Asia/Bangkok', 'China Standard Time': 'Asia/Shanghai',
  'Singapore Standard Time': 'Asia/Singapore', 'Taipei Standard Time': 'Asia/Taipei', 'W. Australia Standard Time': 'Australia/Perth', 'Tokyo Standard Time': 'Asia/Tokyo',
  'Korea Standard Time': 'Asia/Seoul', 'Cen. Australia Standard Time': 'Australia/Adelaide', 'AUS Central Standard Time': 'Australia/Darwin',
  'E. Australia Standard Time': 'Australia/Brisbane', 'AUS Eastern Standard Time': 'Australia/Sydney', 'Tasmania Standard Time': 'Australia/Hobart',
  'New Zealand Standard Time': 'Pacific/Auckland',
};

/** A zone Graph names (IANA, or a common Windows name) as an IANA zone the runtime knows; undefined otherwise. */
export function ianaZone(name: string | null | undefined): string | undefined {
  if (name === null || name === undefined || name === '') { return undefined; }
  if (knownZone(name)) { return name; }
  const mapped = WINDOWS_ZONES[name];
  return mapped !== undefined && knownZone(mapped) ? mapped : undefined;
}

/** The zone, or UTC when the runtime doesn't know it. */
export function zoneOr(zone: string | undefined): string {
  return zone !== undefined && zone !== '' && knownZone(zone) ? zone : 'UTC';
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/** An instant as the wall clock in a zone (`2026-11-09T09:00:00`). */
export function wallAt(ms: number, zone: string): string {
  const parts = Object.fromEntries(formatter(zone).formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return `${parts['year'] ?? ''}-${parts['month'] ?? ''}-${parts['day'] ?? ''}T${parts['hour'] ?? ''}:${parts['minute'] ?? ''}:${parts['second'] ?? ''}`;
}

/** A wall clock in its plain form (`2026-11-09T09:00:00`, fraction dropped), or undefined when it isn't one. */
export function plainWall(text: string): string | undefined {
  const match = WALL.exec(text);
  if (match === null) { return undefined; }
  const [, y, mo, d, h, mi, s] = match;
  const wall = `${y ?? ''}-${mo ?? ''}-${d ?? ''}T${h ?? ''}:${mi ?? ''}:${s ?? '00'}`;
  return Number.isNaN(Date.parse(`${wall}Z`)) ? undefined : wall;
}

/** The zone's offset from UTC at an instant, in minutes (`-300` for New York in winter). */
export function offsetAt(ms: number, zone: string): number {
  const asUtc = Date.parse(`${wallAt(ms, zone)}Z`);
  return Math.round((asUtc - Math.floor(ms / 1_000) * 1_000) / 60_000);
}

/**
 * The instant a wall clock in a zone names. A clock time skipped by a daylight saving change is read with the offset
 * before it; one that happens twice is the first.
 */
export function instantOfWall(wall: string, zone: string): number | undefined {
  const plain = plainWall(wall);
  if (plain === undefined) { return undefined; }
  const asUtc = Date.parse(`${plain}Z`);
  const first = asUtc - offsetAt(asUtc, zone) * 60_000;
  return asUtc - offsetAt(first, zone) * 60_000;
}

/** An offset in ISO form: `Z`, or `±hh:mm`. */
export function offsetText(minutes: number): string {
  if (minutes === 0) { return 'Z'; }
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** An instant as an ISO date-time in a zone, with that zone's offset (`2026-11-09T09:00:00-05:00`). */
export function isoIn(ms: number, zone: string): string {
  return `${wallAt(ms, zone)}${offsetText(offsetAt(ms, zone))}`;
}

/** A date plus days (`2026-12-31` + 1 is `2027-01-01`). */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * The instant a fn's time names: a date-time with an offset is that instant; a date-time without one, or a date (its
 * midnight), is the wall clock in the person's zone. Undefined when it is not a time.
 */
export function instantIn(text: string, zone: string): number | undefined {
  if (DATE.test(text)) { return Number.isNaN(Date.parse(text)) ? undefined : instantOfWall(`${text}T00:00:00`, zone); }
  if (HAS_OFFSET.test(text)) {
    const ms = Date.parse(text);
    return Number.isNaN(ms) ? undefined : ms;
  }
  return instantOfWall(text, zone);
}
