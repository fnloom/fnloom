/**
 * Admin › Models' daily model list in words (`ModelsSyncView`): how old the list in use is (by its own date), a
 * warning when fnloom.com couldn't be reached, whether Sync now is the thing to do, and why it can't be when the hub's
 * operator turned updates off. Pure, so it is tested alone.
 */
import { MODELS_LIST_STALE_MS, type ModelsSyncView } from '@fnloom/core';
import { relativeTime } from '../../ui/format.ts';

/** What the card says. */
export interface ModelsSyncWords {
  /** How old the list in use is and where it came from, or that it is the one installed with fnloom. */
  readonly updated: string;
  /** The warning when the last pull failed, or undefined. */
  readonly warning: string | undefined;
  /** Sync now is called for: the list is out of date, or the last pull failed. */
  readonly urge: boolean;
  /** Why Sync now can't be used (`FNLOOM_MODELS_SYNC=off`), or undefined when it can. */
  readonly blocked: string | undefined;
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
  const made = view.generatedAt === undefined ? Number.NaN : Date.parse(view.generatedAt);
  const checked = view.lastSuccessAt === undefined ? '' : ` Last checked ${ago(view.lastSuccessAt, now, locale)}.`;
  const updated = view.using === 'pulled' && !Number.isNaN(made)
    ? `Model list made ${ago(made, now, locale)}, from ${host} (${counts}).${checked}`
    : view.lastSuccessAt !== undefined
      ? `Checked ${host} ${ago(view.lastSuccessAt, now, locale)}; the list installed with fnloom is newer, so it is used (${counts}).`
      : `Using the model list installed with fnloom (${counts}); it hasn’t been updated from ${host} yet.`;
  const failedLast = view.lastError !== undefined;
  const warning = failedLast ? `Couldn’t update the model list: ${view.lastError}. The hub keeps using the list it has.` : undefined;
  const blocked = view.envOff ? 'Model list updates are turned off for this hub (FNLOOM_MODELS_SYNC=off), so Sync now can’t be used. Whoever runs the hub can turn them back on.' : undefined;
  const urge = blocked === undefined && (failedLast || view.stale);
  const schedule = view.envOff
    ? 'Turned off for this hub (FNLOOM_MODELS_SYNC=off).'
    : !view.enabled
      ? 'Off: the list changes only when you sync or update fnloom.'
      : view.nextAt === undefined ? 'Once a day, early morning (Eastern).' : `Next update ${new Date(view.nextAt).toLocaleString(locale, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.`;
  return { updated, warning, urge, blocked, schedule };
}

function ago(at: number, now: number, locale?: string): string {
  const text = relativeTime(at, now, locale);
  return text === 'just now' || text === 'yesterday' ? text : /\d[mhd]$/.test(text) ? `${text} ago` : `on ${text}`;
}

/** Whether a list made at `at` (its own date) is out of date at `now`. */
export function isStale(at: number | undefined, now: number): boolean {
  return at === undefined || now - at > MODELS_LIST_STALE_MS;
}
