/**
 * The person's current time, as the chat module and every system get it: now, their zone (UTC when the platform
 * doesn't know the one given) and the local time with its offset.
 */
import type { ClientInfo, DevicePlace, TimeInfo, UserActor, UserInfo } from '@fnloom/core';

/** Whether the platform knows an IANA time zone. */
export function knownZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** `now` in a known zone as `2026-11-07T09:30:00-05:00`. */
export function localTime(now: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(new Date(now));
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  const offset = part('timeZoneName').replace('GMT', '');
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}:${part('second')}${offset === '' ? '+00:00' : offset}`;
}

/** The time facts for a person in a zone. */
export function timeInfo(now: number, timeZone: string): TimeInfo {
  const zone = knownZone(timeZone) ? timeZone : 'UTC';
  return { now, timeZone: zone, local: localTime(now, zone) };
}

/** How far a browser's clock may be from the hub's before it is called wrong: a minute. */
export const CLOCK_SKEW_WARN = 60_000;

/**
 * How far a browser's clock is ahead of the hub's (ms; negative: behind), when it is off by more than
 * `CLOCK_SKEW_WARN`; undefined when it is close enough. `travel` is how long the report took to arrive, at most, which
 * isn't counted against the browser.
 */
export function clockSkew(clientNow: number, hubNow: number, travel = 0): number | undefined {
  const ahead = clientNow - hubNow;
  // the browser read its clock before the hub read its own: up to `travel` behind is the trip, not a wrong clock
  const off = ahead < 0 ? Math.min(0, ahead + travel) : ahead;
  return Math.abs(off) > CLOCK_SKEW_WARN ? off : undefined;
}

/** A person's time zone and formats, as `UserInfo` carries them. */
export type Place = Pick<UserInfo, 'timeZone' | 'locale' | 'hourCycle' | 'weekStart'>;

/** The machine's own zone (UTC on most servers). */
export function machineZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * The hub's default place, for a person whose zone it doesn't know yet and for work with no person behind it (a
 * system's own runs): `FNLOOM_TIME_ZONE`, else the machine's zone. Boot sets it once (`setHubPlace`).
 */
let hubPlace: Place = { timeZone: 'UTC', locale: 'en-US' };

/** Set the hub's default place (boot, and tests); an unknown zone falls back to UTC. */
export function setHubPlace(place: { timeZone?: string | undefined; locale?: string | undefined }): Place {
  const timeZone = place.timeZone !== undefined && place.timeZone !== '' && knownZone(place.timeZone) ? place.timeZone : 'UTC';
  hubPlace = { timeZone, locale: place.locale !== undefined && place.locale !== '' ? place.locale : 'en-US' };
  return hubPlace;
}

/** The hub's default place. */
export function defaultPlace(): Place {
  return hubPlace;
}

/** The place fields a profile may hold. */
type ProfilePlace = Pick<UserActor, 'timeZone' | 'locale' | 'hourCycle' | 'weekStart' | 'placeSource'>;

/**
 * Where a person is for a turn: what they set by hand wins; else the browser that sent the request; else what their
 * browser last reported (kept on their profile); else the hub's default. A zone the platform doesn't know is skipped.
 */
export function placeOf(profile: ProfilePlace, client?: Pick<ClientInfo, 'timeZone' | 'locale' | 'hourCycle' | 'weekStart'>): Place {
  const fallback = defaultPlace();
  const manual = profile.placeSource === 'manual';
  const zones = manual ? [profile.timeZone, client?.timeZone] : [client?.timeZone, profile.timeZone];
  const timeZone = zones.find((zone): zone is string => zone !== undefined && knownZone(zone)) ?? fallback.timeZone;
  const [first, second] = manual ? [profile, client] : [client, profile];
  const locale = first?.locale ?? second?.locale ?? fallback.locale;
  const hourCycle = first?.hourCycle ?? second?.hourCycle;
  const weekStart = first?.weekStart ?? second?.weekStart;
  return { timeZone, locale, ...(hourCycle === undefined ? {} : { hourCycle }), ...(weekStart === undefined ? {} : { weekStart }) };
}

/**
 * The profile change that keeps a browser's report (undefined when nothing changes): only for a person who follows
 * their browser, and only a zone the platform knows.
 */
export function devicePatch(profile: ProfilePlace, device: DevicePlace): Partial<ProfilePlace> | undefined {
  if (profile.placeSource === 'manual' || !knownZone(device.timeZone)) return undefined;
  const same = device.timeZone === profile.timeZone && device.locale === profile.locale
    && (device.hourCycle ?? profile.hourCycle) === profile.hourCycle && (device.weekStart ?? profile.weekStart) === profile.weekStart;
  if (same) return undefined;
  return {
    timeZone: device.timeZone, locale: device.locale,
    ...(device.hourCycle === undefined ? {} : { hourCycle: device.hourCycle }), ...(device.weekStart === undefined ? {} : { weekStart: device.weekStart }),
  };
}

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

/**
 * How a person reads dates and times, for the model: `en-GB, 24-hour clock, week starts Monday`. Undefined when only
 * the locale is known (a browser too old to say more, or no browser yet): the locale alone says little.
 */
export function formatsText(place: Place): string | undefined {
  if (place.hourCycle === undefined && place.weekStart === undefined) return undefined;
  return [
    place.locale,
    ...(place.hourCycle === undefined ? [] : [place.hourCycle === 'h12' ? '12-hour clock' : '24-hour clock']),
    ...(place.weekStart === undefined ? [] : [`week starts ${WEEKDAYS[place.weekStart - 1] ?? 'Monday'}`]),
  ].join(', ');
}

/** The weekday name of a moment in a zone ("Saturday"). */
export function weekday(now: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: knownZone(timeZone) ? timeZone : 'UTC', weekday: 'long' }).format(new Date(now));
}
