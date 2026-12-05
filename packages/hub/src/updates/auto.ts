/**
 * Automatic installs ("Install updates automatically", off by default): when one may start, decided from the update
 * found, its check, the settings, the organization's policy and whether anyone is using fnloom. The hub asks every
 * minute (`update.auto`); this file only decides, so it is tested with fixed clocks.
 *
 * It never decides alone when a person must: a check that warns or blocks, a required action before installing, an
 * installer that asks for more than the standard set or is a custom one, data changes (unless "Updates that change
 * data: Install them too"), a version the policy doesn't allow. Then it waits and says why, once, to the admins.
 *
 * When: an update that installs without stopping (rolling) starts when nobody is using fnloom (`idle`), at once
 * (`asap`) or only in the quiet hours (`quiet`). One that needs a short stop, or windows to reload, starts only in the
 * quiet hours, or at once when `asap` and nobody is active. `idle` waits up to 3 days for a quiet moment, then falls
 * back to the quiet hours. A policy's maintenance window must also be open.
 */
import type { AvailableUpdate, CheckReport, UpdateSettings } from '@fnloom/core';
import type { PolicyAnswer, PolicyWindow } from './policy.ts';

/** How long `idle` waits for a quiet moment before it falls back to the quiet hours. */
export const IDLE_GIVE_UP = 3 * 24 * 3_600_000;

/** What the decision reads. */
export interface AutoInput {
  readonly now: number;
  /** The hub's local time zone offset now, in minutes east of UTC (default: this process's). */
  readonly offsetMinutes?: number;
  readonly settings: UpdateSettings;
  readonly found: AvailableUpdate;
  /** The check for this version, if one ran. */
  readonly report?: CheckReport | undefined;
  /** Required actions before installing that are still open and block. */
  readonly blockingBefore: number;
  /** Whether nobody is using fnloom now (no input for 10 minutes, no person's run just started, no answer being written). */
  readonly idle: boolean;
  /** Whether a person is active right now (for `asap` short stops). */
  readonly active: boolean;
  /** Whether an install can run here (a launcher). */
  readonly canInstall: boolean;
  /** Whether this install can run without stopping (the update is rolling and the launcher can hand over). */
  readonly rolling: boolean;
  readonly policy?: { readonly allows: PolicyAnswer; readonly window: PolicyWindow; readonly blockOnWarn: boolean } | undefined;
}

/** What to do now. */
export type AutoDecision =
  | { readonly go: true }
  /** Wait: `person` when only a person can move it on (they are told once), else a time or a quiet moment. */
  | { readonly go: false; readonly why: string; readonly person: boolean; readonly at?: number };

/** Minutes since local midnight of a time. */
function minutesOfDay(at: number, offsetMinutes: number): number {
  const local = new Date(at + offsetMinutes * 60_000);
  return local.getUTCHours() * 60 + local.getUTCMinutes();
}

/** `HH:MM` as minutes. */
function parseTime(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** Whether a time is in the quiet hours (a range may cross midnight: 23:00–05:00). */
export function inQuietHours(at: number, quiet: UpdateSettings['quietHours'], offsetMinutes: number = -new Date(at).getTimezoneOffset()): boolean {
  const now = minutesOfDay(at, offsetMinutes);
  const start = parseTime(quiet.start);
  const end = parseTime(quiet.end);
  if (start === end) return true;
  return start < end ? now >= start && now < end : now >= start || now < end;
}

/** When the quiet hours next start (now, when they already have). */
export function nextQuietStart(at: number, quiet: UpdateSettings['quietHours'], offsetMinutes: number = -new Date(at).getTimezoneOffset()): number {
  if (inQuietHours(at, quiet, offsetMinutes)) return at;
  const now = minutesOfDay(at, offsetMinutes);
  const start = parseTime(quiet.start);
  const wait = (start - now + 1440) % 1440;
  // to the minute: the seconds of now are dropped
  return at - (at % 60_000) + wait * 60_000;
}

/** Decide whether an automatic install starts now. */
export function autoDecision(input: AutoInput): AutoDecision {
  const { found, settings, report } = input;
  const offset = input.offsetMinutes ?? -new Date(input.now).getTimezoneOffset();
  if (!settings.autoInstall) return { go: false, why: 'Installing automatically is off.', person: true };
  if (!input.canInstall) return { go: false, why: 'Installing needs fnloom start (or the desktop app).', person: true };
  if (input.policy?.allows.ok === false) return { go: false, why: input.policy.allows.why, person: true };
  // only a person can move these on
  if (report === undefined || report.to !== found.version) return { go: false, why: 'Checking it works with this hub first.', person: false };
  if (report.verdict === 'block') return { go: false, why: `fnloom ${found.version} can't be installed yet: ${report.items.filter((i) => i.level === 'block').map((i) => i.title).join('; ')}`, person: true };
  if (report.verdict === 'warn') return { go: false, why: `fnloom ${found.version} is waiting for you: ${report.items.filter((i) => i.level === 'warn').map((i) => i.title).join('; ')}`, person: true };
  if (input.blockingBefore > 0) return { go: false, why: `fnloom ${found.version} is waiting for you: something needs doing before it installs.`, person: true };
  if (found.customUpdater) return { go: false, why: `fnloom ${found.version} comes with its own installer, so it waits for you.`, person: true };
  if (found.extraCapabilities.length > 0) return { go: false, why: `fnloom ${found.version}'s installer asks for more than usual (${found.extraCapabilities.join(', ')}), so it waits for you.`, person: true };
  if (found.destructive.length > 0 && settings.dataChanges !== 'install') return { go: false, why: `fnloom ${found.version} changes your data, so it waits for you: ${found.destructive.map((d) => d.what).join(' ')}`, person: true };
  // when
  const window = input.policy?.window;
  if (window !== undefined && !window.open) {
    return { go: false, why: window.why ?? 'Waiting for your organization\'s maintenance window.', person: false, ...(window.next === undefined ? {} : { at: window.next }) };
  }
  const quiet = inQuietHours(input.now, settings.quietHours, offset);
  const quietAt = nextQuietStart(input.now, settings.quietHours, offset);
  const stops = !input.rolling || found.frontendRefresh === 'required';
  if (stops) {
    if (quiet) return { go: true };
    if (settings.when === 'asap' && !input.active) return { go: true };
    return { go: false, why: `fnloom ${found.version} needs a short stop, so it installs in the quiet hours.`, person: false, at: quietAt };
  }
  if (settings.when === 'asap') return { go: true };
  if (settings.when === 'quiet') return quiet ? { go: true } : { go: false, why: 'Installing in the quiet hours.', person: false, at: quietAt };
  // idle: a quiet moment, or the quiet hours once it has waited long enough
  if (input.idle) return { go: true };
  if (input.now - found.foundAt >= IDLE_GIVE_UP && quiet) return { go: true };
  return { go: false, why: 'Installing when nobody is using fnloom.', person: false, ...(input.now - found.foundAt >= IDLE_GIVE_UP ? { at: quietAt } : {}) };
}
