/** Small formatting rules the components share: counts, initials, relative times. Pure, so they are tested alone. */
import { calendarDay, dateOptions, daysBetween } from './place.ts';

/** The most a count badge shows before it says "99+". */
export const COUNT_CAP = 99;

/** A count for a badge: the number, or "99+" past the cap. */
export function countLabel(count: number): string {
  return count > COUNT_CAP ? `${COUNT_CAP}+` : String(count);
}

/** Up to two initials from a name or email: "Ada Lovelace" → "AL", "ada@example.com" → "A". */
export function initials(name: string): string {
  const base = name.includes('@') ? name.slice(0, name.indexOf('@')) : name;
  const words = base.trim().split(/[\s._-]+/).filter((word) => word !== '');
  const letters = words.length > 1 ? [words[0], words.at(-1)] : [words[0]];
  return letters.map((word) => word?.[0]?.toUpperCase() ?? '').join('') || '?';
}

/** A stable hue (0–359) for a name, so the same person always gets the same avatar colour. */
export function hueOf(name: string): number {
  let hash = 0;
  for (const char of name) { hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0; }
  return hash % 360;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * A short relative time: "just now", "5m", "3h" (earlier today), "yesterday" (the calendar day before, in the reader's
 * zone), "4d" (calendar days), then a date ("12 Mar", or "12 Mar 2025" in another year). `locale` is for the date,
 * which follows the reader's language; the zone is theirs (`ui/place.ts`).
 */
export function relativeTime(at: number, now: number, locale?: string): string {
  const ago = now - at;
  if (ago < MINUTE) { return 'just now'; }
  if (ago < HOUR) { return `${Math.floor(ago / MINUTE)}m`; }
  const days = daysBetween(at, now);
  if (days <= 0) { return `${Math.floor(ago / HOUR)}h`; }
  if (days === 1) { return 'yesterday'; }
  if (days < 7) { return `${days}d`; }
  const sameYear = calendarDay(at).slice(0, 4) === calendarDay(now).slice(0, 4);
  return new Date(at).toLocaleDateString(locale, dateOptions(sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }));
}

/** A full date and time for a tooltip or `datetime` attribute's label, in the reader's zone and clock. */
export function fullTime(at: number, locale?: string): string {
  return new Date(at).toLocaleString(locale, dateOptions({ dateStyle: 'medium', timeStyle: 'short' }));
}

/** A long hash cut to its first characters, enough to compare by eye; the whole value belongs in a tooltip. */
export function shortHash(hash: string): string {
  return hash.length > 16 ? `${hash.slice(0, 12)}…` : hash;
}
