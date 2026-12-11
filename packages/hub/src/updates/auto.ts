/**
 * Automatic installs ("Install updates automatically", off by default): when one may start, decided from the update
 * found, its check, the settings, the organization's policy and whether anyone is using fnloom. The hub asks every
 * minute (`update.auto`); this file only decides, so it is tested with fixed clocks.
 *
 * It never decides alone when a person must: a check that warns or blocks, a required action before installing, an
 * installer that asks for more than the standard set or is a custom one, data changes (unless "Updates that change
 * data: Install them too"), a version the policy doesn't allow, a backup an admin must confirm (`personWait`, which a
 * cluster's update Job's start applies too). Then it waits and says why, once, to the admins.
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
  /** A fixed offset of the quiet hours' zone, in minutes east of UTC (tests); else read from `timeZone`. */
  readonly offsetMinutes?: number;
  /** The hub's time zone (IANA), for quiet hours that name none; this process's when absent. */
  readonly timeZone?: string | undefined;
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
  /** The copy of the data needs a person (the organization backs its database up itself and an admin confirms one exists). */
  readonly backupNeedsPerson?: boolean;
}

/** What only a person can move on, whoever starts the install (the timer, a cluster's update Job). */
export type PersonGateInput = Pick<AutoInput, 'found' | 'report' | 'blockingBefore' | 'backupNeedsPerson'> & {
  readonly settings: Pick<UpdateSettings, 'dataChanges'>;
  readonly policy?: { readonly allows: PolicyAnswer } | undefined;
};

/**
 * Why an install nobody started by hand must wait for a person, or undefined when nothing does: a version the policy
 * doesn't allow, a check that warns or blocks, something to do first, a release's own installer, one that asks for more
 * than the standard set (data access among it), data changes unless "Install them too", a backup an admin confirms.
 * Whether the check ran first is the caller's to make sure.
 */
export function personWait(input: PersonGateInput): string | undefined {
  const { found, report, settings } = input;
  if (input.policy?.allows.ok === false) return input.policy.allows.why;
  if (report?.to === found.version && report.verdict === 'block') return `fnloom ${found.version} can't be installed yet: ${report.items.filter((i) => i.level === 'block').map((i) => i.title).join('; ')}`;
  if (report?.to === found.version && report.verdict === 'warn') return `fnloom ${found.version} is waiting for you: ${report.items.filter((i) => i.level === 'warn').map((i) => i.title).join('; ')}`;
  if (input.blockingBefore > 0) return `fnloom ${found.version} is waiting for you: something needs doing before it installs.`;
  if (found.customUpdater) return `fnloom ${found.version} comes with its own installer, so it waits for you.`;
  if (found.extraCapabilities.length > 0) return `fnloom ${found.version}'s installer asks for more than usual (${found.extraCapabilities.join(', ')}), so it waits for you.`;
  if (found.destructive.length > 0 && settings.dataChanges !== 'install') return `fnloom ${found.version} changes your data, so it waits for you: ${found.destructive.map((d) => d.what).join(' ')}`;
  if (input.backupNeedsPerson === true) return `fnloom ${found.version} is waiting for you: your organization backs up the database itself, so an admin confirms a backup first.`;
  return undefined;
}

/** What to do now. */
export type AutoDecision =
  | { readonly go: true }
  /** Wait: `person` when only a person can move it on (they are told once), else a time or a quiet moment. */
  | { readonly go: false; readonly why: string; readonly person: boolean; readonly at?: number };

/** A zone's offset at an instant, in minutes east of UTC; undefined for a zone the platform doesn't know. */
export function offsetIn(at: number, timeZone: string): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(at));
    const part = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value);
    const wall = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'));
    return Math.round((wall - (at - (at % 1_000))) / 60_000);
  } catch {
    return undefined;
  }
}

/**
 * The offset (minutes east of UTC) the quiet hours are read in at an instant: their own zone, else the hub's, else this
 * process's.
 */
export function quietOffset(at: number, quiet: UpdateSettings['quietHours'], hubZone?: string): number {
  for (const zone of [quiet.timeZone, hubZone]) {
    const offset = zone === undefined || zone === '' ? undefined : offsetIn(at, zone);
    if (offset !== undefined) return offset;
  }
  return -new Date(at).getTimezoneOffset();
}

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

/**
 * When the quiet hours next start (now, when they already have). `offsetAt` gives the zone's offset at an instant, so a
 * daylight saving change before the start moves it to the same wall-clock time (a fixed number: the same offset).
 */
export function nextQuietStart(at: number, quiet: UpdateSettings['quietHours'], offsetAt: number | ((at: number) => number) = -new Date(at).getTimezoneOffset()): number {
  const offsetOf = typeof offsetAt === 'number' ? () => offsetAt : offsetAt;
  const offsetMinutes = offsetOf(at);
  if (inQuietHours(at, quiet, offsetMinutes)) return at;
  const now = minutesOfDay(at, offsetMinutes);
  const start = parseTime(quiet.start);
  const wait = (start - now + 1440) % 1440;
  // to the minute: the seconds of now are dropped
  const guess = at - (at % 60_000) + wait * 60_000;
  // a change of offset on the way (a daylight saving change tonight): the start is still that wall-clock time
  return guess + (offsetMinutes - offsetOf(guess)) * 60_000;
}

/** Decide whether an automatic install starts now. */
export function autoDecision(input: AutoInput): AutoDecision {
  const { found, settings, report } = input;
  const offsetAt = (at: number): number => input.offsetMinutes ?? quietOffset(at, settings.quietHours, input.timeZone);
  const offset = offsetAt(input.now);
  if (!settings.autoInstall) return { go: false, why: 'Installing automatically is off.', person: true };
  if (!input.canInstall) return { go: false, why: 'Installing needs fnloom start (or the desktop app).', person: true };
  if (report === undefined || report.to !== found.version) {
    // a version the policy doesn't allow waits for a person even before its check
    if (input.policy?.allows.ok === false) return { go: false, why: input.policy.allows.why, person: true };
    return { go: false, why: 'Checking it works with this hub first.', person: false };
  }
  // only a person can move these on
  const person = personWait(input);
  if (person !== undefined) return { go: false, why: person, person: true };
  // when
  const window = input.policy?.window;
  if (window !== undefined && !window.open) {
    return { go: false, why: window.why ?? 'Waiting for your organization\'s maintenance window.', person: false, ...(window.next === undefined ? {} : { at: window.next }) };
  }
  const quiet = inQuietHours(input.now, settings.quietHours, offset);
  const quietAt = nextQuietStart(input.now, settings.quietHours, offsetAt);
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
