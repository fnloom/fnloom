/**
 * Admin › Models' daily model list in words (`ModelsSyncView`): when the list was last updated, a warning when
 * fnloom.com couldn't be reached, and whether Sync now is the thing to do. Pure, so it is tested alone.
 */
import { MODELS_SYNC_FRESH_MS, type ModelsSyncView } from '@fnloom/core';
import { relativeTime } from '../../ui/format.ts';

/** What the card says. */
export interface ModelsSyncWords {
  /** When the list was last updated, or that it is the one installed with fnloom. */
  readonly updated: string;
  /** The warning when the last pull failed, or undefined. */
  readonly warning: string | undefined;
  /** Sync now is called for: no pull worked in over a day, or the last one failed. */
  readonly urge: boolean;
  /** The daily pull's state under the switch. */
  readonly schedule: string;
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/** The card's words for a view at `now`. */
export function modelsSyncWords(view: ModelsSyncView, now: number, locale?: string): ModelsSyncWords {
  const host = hostOf(view.source);
  const counts = `${view.models} models${view.deprecated > 0 ? `, ${view.deprecated} deprecated` : ''}`;
  const updated = view.using === 'pulled' && view.lastSuccessAt !== undefined
    ? `Model list updated ${ago(view.lastSuccessAt, now, locale)} from ${host} (${counts}).`
    : view.lastSuccessAt !== undefined
      ? `Checked ${host} ${ago(view.lastSuccessAt, now, locale)}; the list installed with fnloom is newer, so it is used (${counts}).`
      : `Using the model list installed with fnloom (${counts}); it hasn’t been updated from ${host} yet.`;
  const failedLast = view.lastError !== undefined;
  const warning = failedLast ? `Couldn’t update the model list: ${view.lastError}. The hub keeps using the list it has.` : undefined;
  const urge = failedLast || view.stale;
  const schedule = view.envOff
    ? 'Turned off for this hub (FNLOOM_MODELS_SYNC=off).'
    : !view.enabled
      ? 'Off: the list changes only when you sync or update fnloom.'
      : view.nextAt === undefined ? 'Once a day, early morning (Eastern).' : `Next update ${new Date(view.nextAt).toLocaleString(locale, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.`;
  return { updated, warning, urge, schedule };
}

function ago(at: number, now: number, locale?: string): string {
  const text = relativeTime(at, now, locale);
  return text === 'just now' || text === 'yesterday' ? text : /\d[mhd]$/.test(text) ? `${text} ago` : `on ${text}`;
}

/** Whether a list last updated at `at` is over a day old at `now`. */
export function isStale(at: number | undefined, now: number): boolean {
  return at === undefined || now - at > MODELS_SYNC_FRESH_MS;
}
