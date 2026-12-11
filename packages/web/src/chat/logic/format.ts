/** Numbers and times people read in the chat: money, durations, sizes, token counts and the cache-miss rule's time. Pure, so they are tested alone. */
import { calendarDay, dateOptions } from '../../ui/place.ts';

/** Dollars, the one way every place writes them (core's `formatCost`): "$0", "<$0.0001", "$0.0024", "$0.70", "$12.3456". */
export { formatCost } from '@fnloom/core';

/** A duration in ms: "850ms", "4.2s", "1m 05s", "2h 03m". */
export function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1_000) { return `${safe}ms`; }
  if (safe < 60_000) { return `${(safe / 1_000).toFixed(safe < 10_000 ? 1 : 0)}s`; }
  const minutes = Math.floor(safe / 60_000);
  if (minutes < 60) { return `${minutes}m ${String(Math.floor((safe % 60_000) / 1_000)).padStart(2, '0')}s`; }
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** A size in bytes: "512 B", "4.2 KB", "12 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1_024) { return `${bytes} B`; }
  const units = ['KB', 'MB', 'GB', 'TB'] as const;
  let value = bytes / 1_024;
  let unit = 0;
  while (value >= 1_024 && unit < units.length - 1) { value /= 1_024; unit++; }
  return `${value < 10 ? value.toFixed(1) : value.toFixed(0)} ${units[unit] ?? 'TB'}`;
}

/** A token count: "820", "12.4k", "1.2M". */
export function formatTokens(count: number): string {
  if (count < 1_000) { return String(count); }
  if (count < 1_000_000) { return `${(count / 1_000).toFixed(count < 10_000 ? 1 : 0)}k`; }
  return `${(count / 1_000_000).toFixed(1)}M`;
}

/** Shorten text to `max` characters on a word boundary (core's, shared with the hub). */
export { clamp } from '@fnloom/core';

/** What the wavy rule over an answer that read no prompt cache says when hovered. */
export const CACHE_MISS_TIP = 'The model re-read the whole chat (no cache hit)';
/** The words on the cache-miss rule itself, before its time, so it reads without the tooltip (phones have none). */
export const CACHE_MISS_WORDS = 'Re-read the chat, no cache';

/** The cache-miss rule's label: the call's time ("14:05"), with its date when it isn't today ("Mon 3 Nov, 14:05"). */
export function cacheMissLabel(at: number, now: number, locale?: string): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString(locale, dateOptions({ hour: 'numeric', minute: '2-digit' }));
  if (calendarDay(at) === calendarDay(now)) { return time; }
  const sameYear = calendarDay(at).slice(0, 4) === calendarDay(now).slice(0, 4);
  const day = date.toLocaleDateString(locale, dateOptions({ weekday: 'short', day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) }));
  return `${day}, ${time}`;
}
